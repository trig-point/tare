import { z } from "zod";
import { writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { insertOrderPreview } from "../queries/grocery/insert-order-preview.ts";
import { readActiveOrderPreview } from "../queries/grocery/read-active-order-preview.ts";
import { readOrder } from "../queries/grocery/read-order.ts";
import { readOrderPreview } from "../queries/grocery/read-order-preview.ts";
import { supersedeOrderPreviews } from "../queries/grocery/supersede-order-previews.ts";
import { canonical, groceryPlan, sha256 } from "./flow.ts";
import {
  derivePreview,
  previewOrderInput,
  previewOrderOutput,
  samePair,
} from "./order-preview.ts";
import { connection, type SetupContext } from "./order-setups.ts";

type PreviewInput = z.output<typeof previewOrderInput>;
type Preview = Awaited<ReturnType<typeof derivePreview>>;
const stale = () => new OperationError(409, "grocery_snapshot_stale");
const storedPlans = z.array(
  previewOrderOutput.shape.plans.element.omit({ summary: true }).extend({
    plan: z.string(),
  }),
);

function parseStored<Schema extends z.ZodType>(schema: Schema, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw stale();
  return parsed.data;
}

function checkPair(context: SetupContext, pair: Preview["pair"]) {
  if (!samePair(pair, connection(context)))
    throw new OperationError(409, "grocery_connection_changed");
}

function checkCurrent(
  context: SetupContext,
  input: PreviewInput,
  { order, pair }: Pick<Preview, "order" | "pair">,
) {
  checkPair(context, pair);
  const current = readOrder(context.database, {
    issuer: input.issuer,
    source_order_id: input.source_order_id,
    user_id: context.user_id,
  });
  if (current?.id !== order.id || current.revision !== order.revision)
    throw new OperationError(409, "grocery_order_changed");
}

function checkDecisions(preview: Preview) {
  if (preview.readDecisionFingerprint() !== preview.decisionFingerprint)
    throw stale();
}

function planRecords(preview: Preview) {
  return preview.kept.map(({ line_ids, plan_hash, plan }) => ({
    line_ids,
    plan_hash,
    plan: canonical(plan),
  }));
}

export async function previewGroceryOrder(
  context: SetupContext,
  input: PreviewInput,
) {
  const preview = await derivePreview(context, input);
  const { order, pair, selected, plans, waiting, snapshot_hash } = preview;
  const { database } = context;
  const snapshot_id = writeTransaction(database, () => {
    checkCurrent(context, input, preview);
    checkDecisions(preview);
    if (snapshot_hash === null) {
      supersedeOrderPreviews(database, { order_id: order.id });
      return null;
    }
    const scope = { order_id: order.id, order_revision: order.revision };
    const active = readActiveOrderPreview(database, scope);
    if (active?.snapshot_hash === snapshot_hash) return active.id;
    supersedeOrderPreviews(database, { order_id: order.id });
    const inserted = insertOrderPreview(database, {
      ...scope,
      ...pair,
      selected: JSON.stringify(selected),
      snapshot_hash,
      plans: JSON.stringify(planRecords(preview)),
      waiting: JSON.stringify(waiting),
      created_at: context.now,
    });
    if (!inserted) throw new Error("Order preview insert returned no id");
    return inserted.id;
  });
  return {
    snapshot_id,
    snapshot_hash,
    revision: order.revision,
    plans,
    waiting,
  };
}

export async function verifyOrderSnapshot(
  context: SetupContext,
  snapshot_id: number,
  expectedHash: string,
) {
  const { database, user_id } = context;
  const row = readOrderPreview(database, { id: snapshot_id, user_id });
  if (!row) throw new OperationError(404, "grocery_not_found");
  if (row.state !== "active") throw stale();
  if (row.snapshot_hash !== expectedHash) throw stale();
  checkPair(context, row);
  const {
    id,
    order_id,
    order_revision,
    snapshot_hash,
    generation,
    restore_nonce,
  } = row;
  const input = parseStored(previewOrderInput, {
    issuer: row.issuer,
    source_order_id: row.source_order_id,
    expected_revision: order_revision,
    line_ids: JSON.parse(row.selected),
  });
  const fresh = await derivePreview(context, input);
  checkCurrent(context, input, { order: fresh.order, pair: row });
  if (!samePair(fresh.pair, row))
    throw new OperationError(409, "grocery_connection_changed");
  const active = readActiveOrderPreview(database, { order_id, order_revision });
  if (active?.id !== id || fresh.snapshot_hash !== snapshot_hash) throw stale();

  const records = parseStored(storedPlans, JSON.parse(row.plans));
  const waiting = parseStored(
    previewOrderOutput.shape.waiting,
    JSON.parse(row.waiting),
  );
  const plans = records.map(({ line_ids, plan_hash, plan: text }) => {
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) throw stale();
      throw error;
    }
    const plan = parseStored(groceryPlan, decoded);
    if (sha256(canonical(plan)) !== plan_hash) throw stale();
    return { line_ids, plan_hash, plan };
  });
  if (
    JSON.stringify(records) !== JSON.stringify(planRecords(fresh)) ||
    JSON.stringify(waiting) !== JSON.stringify(fresh.waiting)
  )
    throw stale();
  checkDecisions(fresh);
  return {
    id,
    order_id,
    order_revision,
    selected: fresh.selected,
    snapshot_hash,
    generation,
    restore_nonce,
    plans,
    waiting,
  };
}
