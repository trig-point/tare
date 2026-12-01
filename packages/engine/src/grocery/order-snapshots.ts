import type { z } from "zod";
import { writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { insertOrderPreview } from "../queries/grocery/insert-order-preview.ts";
import { readActiveOrderPreview } from "../queries/grocery/read-active-order-preview.ts";
import { readOrder } from "../queries/grocery/read-order.ts";
import { readOrderPreview } from "../queries/grocery/read-order-preview.ts";
import { supersedeOrderPreviews } from "../queries/grocery/supersede-order-previews.ts";
import { canonical } from "./flow.ts";
import {
  type GrocyMemo,
  type GrocyReads,
  replayGrocy,
  runGrocy,
} from "./grocy-reads.ts";
import { previewOrderInput, previewReads, samePair } from "./order-preview.ts";
import { connection, type SetupContext } from "./order-setups.ts";

type PreviewInput = z.output<typeof previewOrderInput>;
type Preview = ReturnType<typeof previewReads> extends GrocyReads<infer Result>
  ? Result
  : never;
const stale = () => new OperationError(409, "grocery_snapshot_stale");
function checkPair(context: SetupContext, pair: Preview["pair"]) {
  if (!samePair(pair, connection(context)))
    throw new OperationError(409, "grocery_connection_changed");
}

function checkCurrent(
  context: SetupContext,
  input: PreviewInput,
  pair: Preview["pair"],
  id: number,
  revision: number,
) {
  checkPair(context, pair);
  const current = readOrder(context.database, {
    issuer: input.issuer,
    source_order_id: input.source_order_id,
    user_id: context.user_id,
  });
  if (current?.id !== id || current.revision !== revision)
    throw new OperationError(409, "grocery_order_changed");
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
  const memo: GrocyMemo = new Map();
  const observed = await runGrocy(previewReads(context, input), memo);
  const { database } = context;
  return writeTransaction(database, () => {
    const { order: before, pair: originalPair } = observed;
    checkCurrent(context, input, originalPair, before.id, before.revision);
    const preview = replayGrocy(previewReads(context, input), memo);
    const { order, pair, selected, plans, waiting, snapshot_hash } = preview;
    const response = {
      snapshot_hash,
      revision: order.revision,
      plans,
      waiting,
    };
    if (snapshot_hash === null) {
      supersedeOrderPreviews(database, { order_id: order.id });
      return { ...response, snapshot_id: null };
    }
    const scope = { order_id: order.id, order_revision: order.revision };
    const active = readActiveOrderPreview(database, scope);
    if (active?.snapshot_hash === snapshot_hash)
      return { ...response, snapshot_id: active.id };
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
    return { ...response, snapshot_id: inserted.id };
  });
}

function snapshotInput(row: NonNullable<ReturnType<typeof readOrderPreview>>) {
  const selection = previewOrderInput.safeParse({
    issuer: row.issuer,
    source_order_id: row.source_order_id,
    expected_revision: row.order_revision,
    line_ids: JSON.parse(row.selected),
  });
  if (!selection.success) throw stale();
  return selection.data;
}

export async function fetchSnapshotReads(
  context: SetupContext,
  snapshot_id: number,
  expectedHash: string,
) {
  const { database, user_id } = context;
  const row = readOrderPreview(database, { id: snapshot_id, user_id });
  if (!row) throw new OperationError(404, "grocery_not_found");
  if (row.state !== "active" || row.snapshot_hash !== expectedHash)
    throw stale();
  checkPair(context, row);
  const input = snapshotInput(row);
  const memo: GrocyMemo = new Map();
  await runGrocy(previewReads(context, input), memo);
  return { row, input, memo };
}

export function checkSnapshot(
  context: SetupContext,
  fetched: Awaited<ReturnType<typeof fetchSnapshotReads>>,
) {
  const { database, user_id } = context;
  const { row, input, memo } = fetched;
  const {
    id,
    order_id,
    order_revision,
    snapshot_hash,
    generation,
    restore_nonce,
  } = row;
  checkCurrent(context, input, row, order_id, order_revision);
  const active = readOrderPreview(database, { id, user_id });
  if (active?.state !== "active" || active.snapshot_hash !== snapshot_hash)
    throw stale();
  const fresh = replayGrocy(previewReads(context, snapshotInput(active)), memo);
  if (fresh.snapshot_hash !== snapshot_hash) throw stale();
  if (
    active.plans !== JSON.stringify(planRecords(fresh)) ||
    active.waiting !== JSON.stringify(fresh.waiting)
  )
    throw stale();
  return {
    id,
    order_id,
    order_revision,
    selected: fresh.selected,
    snapshot_hash,
    generation,
    restore_nonce,
    plans: fresh.kept,
    waiting: fresh.waiting,
  };
}

export async function verifyOrderSnapshot(
  context: SetupContext,
  snapshot_id: number,
  expectedHash: string,
) {
  const fetched = await fetchSnapshotReads(context, snapshot_id, expectedHash);
  return context.database.transaction(() => checkSnapshot(context, fetched))();
}
