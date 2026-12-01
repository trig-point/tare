import { z } from "zod";
import { OperationError } from "../operations/registry.ts";
import { readCurrentLineAttachment } from "../queries/grocery/read-current-line-attachment.ts";
import { readLineAttachment } from "../queries/grocery/read-line-attachment.ts";
import { readOrder } from "../queries/grocery/read-order.ts";
import { readOrderLines } from "../queries/grocery/read-order-lines.ts";
import { readStagedSetup } from "../queries/grocery/read-staged-setup.ts";
import { canonical, type GroceryService, sha256 } from "./flow.ts";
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
  recordGroceryOrderInput,
  type StoredLine,
} from "./orders.ts";

export const listOrderInput = recordGroceryOrderInput.pick({
  issuer: true,
  source_order_id: true,
});
type OrderKey = z.output<typeof listOrderInput>;
const descriptor = z.union([
  z.strictObject({ id: z.number().int().positive() }),
  z.strictObject({ name: z.string() }),
]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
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
  match,
  reason: z.string().nullable(),
  pending: z.boolean(),
  summary: summary.optional(),
  plan_hash: hash.optional(),
  setup_hash: hash.optional(),
});
export const listOrderOutput = z.strictObject({
  revision: groceryOrderOutput.shape.revision,
  lines: z.array(lineOutput),
});

type Pair = ReturnType<typeof connection>;
const samePair = (left: Pair, right: Pair) =>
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
) => ({ match, reason, pending, setup_hash, plan: null });

export async function deriveOrderLine(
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
    const decision = await grocery.decideLine(user_id, keys, options);
    classification = decision.kind;
    if (decision.kind === "ignored") return waiting("ignored", "line_ignored");
    if (decision.kind === "held") return waiting("held", decision.reason);
    if (!line.purchased_date)
      return waiting(classification, "no_purchase_date");
    if (line.delivered_micros === 0)
      return waiting(classification, "no_delivery");

    let setup: z.output<typeof setupInput>;
    let stock: number;
    let shelfLife: number | null;
    if (decision.kind === "mapped") {
      const location = await grocery.productLocation(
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
      setup = setupInput.parse(JSON.parse(staged.input));
      stock = attachment.stock_per_unit_micros;
      shelfLife = attachment.shelf_life_days;
    }

    const evidence = lineAmount(line, stock, shelfLife);
    if (!evidence) return waiting(classification, "amount_not_exact");
    const proposal = await grocery.proposeLinked(
      user_id,
      { ...setup, ...evidence.input },
      options,
      classification === "mapped",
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

export async function listGroceryOrder(context: SetupContext, key: OrderKey) {
  const grocery = service(context);
  const { database, user_id } = context;
  const orderKey = { ...key, user_id };
  const order = readOrder(database, orderKey);
  if (!order) throw new OperationError(404, "grocery_not_found");
  const pair = connection(context);
  const lines: z.output<typeof lineOutput>[] = [];
  for (const line of readOrderLines(database, { order_id: order.id })) {
    const { plan, ...result } = await deriveOrderLine(
      context,
      grocery,
      key,
      line,
      order.revision,
      pair,
    );
    lines.push({
      source_line_id: line.source_line_id,
      revision: line.revision,
      state: lineOutput.shape.state.parse(line.state),
      ...result,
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
  return { revision: order.revision, lines };
}
