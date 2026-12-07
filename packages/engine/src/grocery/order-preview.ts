import { z } from "zod";
import { OperationError } from "../operations/registry.ts";
import { listOrders } from "../queries/grocery/list-orders.ts";
import { readCurrentLineAttachment } from "../queries/grocery/read-current-line-attachment.ts";
import { readLineAttachment } from "../queries/grocery/read-line-attachment.ts";
import { readOrder } from "../queries/grocery/read-order.ts";
import { readOrderLines } from "../queries/grocery/read-order-lines.ts";
import { readStagedSetup } from "../queries/grocery/read-staged-setup.ts";
import {
  addOf,
  canonical,
  type GroceryService,
  sha256,
  touches,
} from "./flow.ts";
import { runGrocy } from "./grocy-reads.ts";
import { exactGroupedReceipt, orderAmount } from "./order-amounts.ts";
import {
  confirmedLinePlan,
  connection,
  lineAmount,
  lineKeys,
  type SetupContext,
  service,
  setupInput,
} from "./order-setups.ts";
import {
  groceryOrderOutput,
  ignoreGroceryOrderInput,
  type OrderContext,
  recordGroceryOrderInput,
  type StoredLine,
} from "./orders.ts";

export const listOrderInput = recordGroceryOrderInput.pick({
  issuer: true,
  source_order_id: true,
});
type OrderKey = z.output<typeof listOrderInput>;
export const orderIndexOutput = z.object({
  orders: z.array(
    listOrderInput.extend({
      placed_at: recordGroceryOrderInput.shape.placed_at,
      delivered_at: recordGroceryOrderInput.shape.delivered_at,
    }),
  ),
});
export const listGroceryOrders = ({ database, user_id }: OrderContext) =>
  orderIndexOutput.parse({ orders: listOrders(database, { user_id }) });
const descriptor = z.union([
  z.strictObject({ id: z.number().int().positive() }),
  z.strictObject({ name: z.string() }),
]);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
const summary = z.strictObject({
  food: descriptor,
  product: descriptor,
  unit: descriptor,
  location: descriptor,
  amount: z.number().positive(),
  purchased_date: z.iso.date(),
  best_before_date: z.union([z.iso.date(), z.literal("never")]),
});
const match = z.enum([
  "mapped",
  "unmapped",
  "held",
  "ignored",
  "staged",
  "attached",
]);
const lineOutput = z.strictObject({
  ...groceryOrderOutput.shape.lines.element.shape,
  name: recordGroceryOrderInput.shape.lines.element.shape.name,
  match,
  reason: z.string().nullable(),
  pending: z.boolean(),
  reconcile: z.array(z.enum(["reopen", "mark_stocked", "ignore"])).optional(),
  summary: summary.optional(),
  plan_hash: hash.optional(),
  setup_hash: hash.optional(),
});
export const listOrderOutput = z.strictObject({
  revision: groceryOrderOutput.shape.revision,
  lines: z.array(lineOutput),
});

type Pair = ReturnType<typeof connection>;
export const samePair = (left: Pair, right: Pair) =>
  left.generation === right.generation &&
  left.restore_nonce === right.restore_nonce;
type Match = z.output<typeof match>;
type Plan = NonNullable<ReturnType<typeof confirmedLinePlan>>;

const describe = (item: { id: number } | { create: { name: string } }) =>
  "id" in item ? { id: item.id } : { name: item.create.name };

function summarize(plan: Plan): z.output<typeof summary> {
  return {
    food:
      "food_id" in plan.food ? { id: plan.food.food_id } : describe(plan.food),
    product: describe(plan.product),
    unit: describe(plan.unit),
    location: describe(plan.location),
    amount: plan.amount,
    purchased_date: plan.purchased_date,
    best_before_date: plan.best_before_date,
  };
}

const waiting = (
  match: Match,
  reason: string,
  pending = false,
  setup_hash?: string,
) => ({ match, reason, pending, setup_hash, plan: null, evidence: undefined });

function* orderLineReads(
  context: SetupContext,
  grocery: GroceryService,
  key: OrderKey,
  line: StoredLine,
  revision: number,
  pair: Pair,
) {
  if (line.state !== "open")
    return waiting(
      line.state === "ignored" ? "ignored" : "held",
      line.state === "held" ? "line_held" : "line_locked",
    );

  const { database, user_id, options } = context;
  const keys = lineKeys(key, line);
  let classification: Match = "held";
  try {
    const decision = yield* grocery.decideLineReads(user_id, keys, options);
    classification = decision.kind;
    if (decision.kind === "ignored") return waiting("ignored", "line_ignored");
    if (decision.kind === "held") return waiting("held", decision.reason);
    if (!line.purchased_date)
      return waiting(classification, "no_purchase_date");
    if (line.delivered_micros === 0)
      return waiting(classification, "no_delivery");

    let setup: z.output<typeof setupInput>;
    let stagedSetup: typeof setup | undefined;
    let stock: number;
    let shelfLife: number | null;
    let setupHash: string | null = null;
    if (decision.kind === "mapped") {
      const location = yield* grocery.productLocationReads(
        user_id,
        decision.productId,
        options,
      );
      if (location === null) return waiting("mapped", "product_missing");
      setup = {
        food: { food_id: decision.foodId },
        unit: { id: decision.stockUnitId },
        location: { id: location },
        product: { id: decision.productId },
        quantity_per_serving: decision.quantityPerServing,
      };
      stock = decision.details.stockPerUnitMicros;
      shelfLife = decision.details.shelfLifeDays;
    } else {
      const lineKey = { line_id: line.id };
      const staged = readStagedSetup(database, lineKey);
      const attachment = readLineAttachment(database, lineKey);
      if (grocery.hasLineEvidence(user_id, keys))
        return waiting("held", "stale");
      const stagedHash =
        staged &&
        samePair(staged, pair) &&
        staged.order_revision_seen === revision
          ? staged.input_hash
          : undefined;
      if (!attachment)
        return waiting(
          stagedHash ? "staged" : "unmapped",
          "setup_needed",
          true,
          stagedHash,
        );
      const current = readCurrentLineAttachment(database, {
        ...lineKey,
        ...pair,
        line_revision_seen: line.revision,
      });
      if (
        !current ||
        !staged ||
        !samePair(staged, pair) ||
        staged.id !== attachment.setup_id ||
        staged.input_hash !== attachment.setup_hash
      )
        return waiting("unmapped", "setup_stale", true, stagedHash);
      classification = "attached";
      if (options.unsafeEgress?.(staged.input))
        return waiting("attached", "invalid_request");
      stagedSetup = setupInput.parse(JSON.parse(staged.input));
      setup = { ...stagedSetup };
      if ("create" in setup.unit && attachment.unit_id !== null)
        setup.unit = { id: attachment.unit_id };
      if ("create" in setup.location && attachment.location_id !== null)
        setup.location = { id: attachment.location_id };
      if ("create" in setup.product && attachment.product_id !== null)
        setup.product = { id: attachment.product_id };
      if ("create" in setup.food && attachment.food_id !== null)
        setup.food = { food_id: attachment.food_id };
      setupHash = attachment.setup_hash;
      stock = attachment.stock_per_unit_micros;
      shelfLife = attachment.shelf_life_days;
    }

    const evidence = lineAmount(line, stock, shelfLife);
    if (!evidence) return waiting(classification, "amount_not_exact");
    const proposal = yield* grocery.proposeLinkedReads(
      user_id,
      { ...setup, ...evidence.input },
      options,
      classification === "mapped",
      stagedSetup,
    );
    if (classification === "attached" && grocery.hasLineEvidence(user_id, keys))
      return waiting("held", "stale");
    const plan = confirmedLinePlan(proposal, evidence);
    if (!plan)
      return waiting(
        classification,
        proposal.issues[0]?.code ?? "amount_not_exact",
      );
    return {
      match: classification,
      reason: null,
      pending: false,
      setup_hash: undefined,
      plan,
      evidence: {
        source_line_id: line.source_line_id,
        revision: line.revision,
        setup_hash: setupHash,
        stock_per_unit_micros: stock,
        shelf_life_days: shelfLife,
        scaled: evidence.scaled,
      },
    };
  } catch (error) {
    if (error instanceof OperationError) {
      if (error.status === 503)
        return waiting(
          classification === "unmapped" ? "held" : classification,
          "grocy_unavailable",
        );
      if (
        error.code === "food_not_found" ||
        error.code === "serving_basis_mismatch"
      )
        return waiting(classification, error.code);
    }
    throw error;
  }
}

const deriveOrderLine = (...args: Parameters<typeof orderLineReads>) =>
  runGrocy(orderLineReads(...args));

export async function listGroceryOrder(context: SetupContext, key: OrderKey) {
  const grocery = service(context);
  const { database, user_id } = context;
  const orderKey = { ...key, user_id };
  const order = readOrder(database, orderKey);
  if (!order) throw new OperationError(404, "grocery_not_found");
  const pair = connection(context);
  const lines: z.output<typeof lineOutput>[] = [];
  for (const line of readOrderLines(database, { order_id: order.id })) {
    const { plan, match, reason, pending, setup_hash } = await deriveOrderLine(
      context,
      grocery,
      key,
      line,
      order.revision,
      pair,
    );
    lines.push({
      source_line_id: line.source_line_id,
      name: line.name,
      revision: line.revision,
      state: lineOutput.shape.state.parse(line.state),
      match,
      reason,
      pending,
      setup_hash,
      ...(line.state === "held" && {
        reconcile:
          line.delivered_micros === 0
            ? ["reopen", "ignore"]
            : ["reopen", "mark_stocked", "ignore"],
      }),
      ...(plan && {
        summary: summarize(plan),
        plan_hash: sha256(canonical(plan)),
      }),
    });
  }
  if (!samePair(pair, connection(context)))
    throw new OperationError(409, "grocery_connection_changed");
  const current = readOrder(database, orderKey);
  if (current?.id !== order.id || current.revision !== order.revision)
    throw new OperationError(409, "grocery_order_changed");
  const currentLines = readOrderLines(database, { order_id: order.id });
  if (
    currentLines.length !== lines.length ||
    lines.some(({ source_line_id, revision, state }, index) => {
      const line = currentLines[index];
      return (
        line?.source_line_id !== source_line_id ||
        line.revision !== revision ||
        line.state !== state
      );
    })
  )
    throw new OperationError(409, "grocery_order_changed");
  return { revision: order.revision, lines };
}

const sourceLineId = ignoreGroceryOrderInput.shape.source_line_id;
export const previewOrderInput = listOrderInput.extend({
  expected_revision: ignoreGroceryOrderInput.shape.expected_revision,
  line_ids: z
    .array(sourceLineId)
    .min(1)
    .max(60)
    .refine((ids) => new Set(ids).size === ids.length),
});
const membership = {
  line_ids: z.array(sourceLineId),
  plan_hash: hash,
};
const waitingLine = z.strictObject({
  source_line_id: sourceLineId,
  reason: z.string(),
});
export const previewOrderOutput = z.strictObject({
  snapshot_id: z.number().int().positive().nullable(),
  snapshot_hash: hash.nullable(),
  revision: groceryOrderOutput.shape.revision,
  plans: z.array(z.strictObject({ ...membership, summary })),
  waiting: z.array(waitingLine),
});

type Evidence = NonNullable<
  Awaited<ReturnType<typeof deriveOrderLine>>["evidence"]
>;
type WaitingLine = z.output<typeof waitingLine>;
type Candidate = {
  plan: Plan;
  lines: Evidence[];
  keys: Set<string>;
};

function groupAmount(plan: Plan, lines: Evidence[]) {
  const split = lines.map(({ scaled }) => scaled);
  const total = split.reduce((sum, scaled) => sum + scaled, 0n);
  const amount = orderAmount(total);
  if (amount === null) return null;
  const grouped = { ...plan, amount };
  const location = "id" in plan.location ? plan.location.id : 1;
  const product = "id" in plan.product ? plan.product.id : 1;
  return exactGroupedReceipt(addOf(grouped, location), product, total, split)
    ? grouped
    : null;
}

function siblingReason(plan: Plan, keys: Set<string>, kept: Candidate[]) {
  for (const kind of ["unit", "location", "product"] as const) {
    const descriptor = plan[kind];
    if (
      "create" in descriptor &&
      kept.some(({ plan: earlier }) => {
        const other = earlier[kind];
        return (
          "create" in other && other.create.name === descriptor.create.name
        );
      })
    )
      return "sibling_create_name";
  }
  const { food } = plan;
  if (
    "food_id" in food &&
    kept.some(
      ({ plan: earlier }) =>
        "food_id" in earlier.food && earlier.food.food_id === food.food_id,
    )
  )
    return "second_plan_for_food";
  if (kept.some((earlier) => [...keys].some((key) => earlier.keys.has(key))))
    return "sibling_overlap";
}

function groupKey(plan: Plan) {
  return JSON.stringify([
    plan.food,
    plan.product,
    plan.unit,
    plan.location,
    plan.purchased_date,
    plan.best_before_date,
    plan.quantity_per_serving,
  ]);
}

export function* previewReads(
  context: SetupContext,
  input: z.output<typeof previewOrderInput>,
) {
  const grocery = service(context);
  const { database, user_id } = context;
  const { issuer, source_order_id } = input;
  const key = { issuer, source_order_id };
  const orderKey = { ...key, user_id };
  const order = readOrder(database, orderKey);
  if (!order) throw new OperationError(404, "grocery_not_found");
  if (input.expected_revision !== order.revision)
    throw new OperationError(409, "grocery_order_changed");
  const selected = [...input.line_ids].sort();
  const ids = new Set(selected);
  const lines = readOrderLines(database, { order_id: order.id }).filter(
    (line) => ids.has(line.source_line_id),
  );
  if (lines.length !== ids.size)
    throw new OperationError(404, "grocery_not_found");

  const pair = connection(context);
  const groups = new Map<string, Candidate>();
  const candidates: Candidate[] = [];
  const refused = new Map<string, string>();
  const evidence = [];
  for (const line of lines) {
    const result = yield* orderLineReads(
      context,
      grocery,
      key,
      line,
      order.revision,
      pair,
    );
    evidence.push(
      result.evidence
        ? { ...result.evidence, scaled: result.evidence.scaled.toString() }
        : {
            source_line_id: line.source_line_id,
            revision: line.revision,
            setup_hash: result.setup_hash ?? null,
          },
    );
    if (!result.plan) {
      refused.set(line.source_line_id, result.reason);
      continue;
    }
    const { plan } = result;
    const keys = [
      ...touches(plan),
      ...lineKeys(key, line).flatMap((entry) =>
        entry.kind === "barcode"
          ? touches({ barcode: { ...entry, amount: plan.amount } })
          : [],
      ),
    ];
    const signature = result.match === "mapped" ? groupKey(plan) : null;
    const existing = signature === null ? undefined : groups.get(signature);
    if (existing) {
      existing.lines.push(result.evidence);
      for (const overlap of keys) existing.keys.add(overlap);
    } else {
      const candidate = { plan, lines: [result.evidence], keys: new Set(keys) };
      candidates.push(candidate);
      if (signature !== null) groups.set(signature, candidate);
    }
  }
  const kept: Candidate[] = [];
  for (const candidate of candidates) {
    const plan =
      candidate.lines.length === 1
        ? candidate.plan
        : groupAmount(candidate.plan, candidate.lines);
    const reason = plan
      ? siblingReason(plan, candidate.keys, kept)
      : "amount_not_exact";
    if (reason) {
      for (const line of candidate.lines)
        refused.set(line.source_line_id, reason);
    } else if (plan) kept.push({ ...candidate, plan });
  }
  const waiting: WaitingLine[] = lines.flatMap(({ source_line_id }) => {
    const reason = refused.get(source_line_id);
    return reason ? [{ source_line_id, reason }] : [];
  });
  const approved = kept.map(({ plan, lines }) => ({
    line_ids: lines.map(({ source_line_id }) => source_line_id),
    plan_hash: sha256(canonical(plan)),
    plan,
  }));
  const plans = approved.map(({ line_ids, plan_hash, plan }) => ({
    line_ids,
    plan_hash,
    summary: summarize(plan),
  }));
  const scope = { order_id: order.id, order_revision: order.revision };
  const snapshot_hash = plans.length
    ? sha256(
        JSON.stringify({
          ...scope,
          ...key,
          ...pair,
          selected,
          plans: plans.map(({ line_ids, plan_hash }) => ({
            line_ids,
            plan_hash,
          })),
          waiting,
          evidence,
        }),
      )
    : null;
  return {
    order,
    pair,
    selected,
    kept: approved,
    plans,
    waiting,
    snapshot_hash,
  };
}
