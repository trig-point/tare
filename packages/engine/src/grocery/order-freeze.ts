import { z } from "zod";
import { afterCommit, writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { consumeOrderPreview } from "../queries/grocery/consume-order-preview.ts";
import { freezeOrderLine } from "../queries/grocery/freeze-order-line.ts";
import { insertFreeze } from "../queries/grocery/insert-freeze.ts";
import { insertFreezeLine } from "../queries/grocery/insert-freeze-line.ts";
import { insertFreezePlan } from "../queries/grocery/insert-freeze-plan.ts";
import { listFrozenPlans } from "../queries/grocery/list-frozen-plans.ts";
import { readOrderLines } from "../queries/grocery/read-order-lines.ts";
import { canonical, openRequestOverlaps, touches } from "./flow.ts";
import { hash, previewOrderInput } from "./order-preview.ts";
import { type SetupContext, service } from "./order-setups.ts";
import { checkSnapshot, fetchSnapshotReads } from "./order-snapshots.ts";
import { linkedFreezeShipped } from "./orders.ts";
import { groceryPlan } from "./proposal.ts";
import { newRunnerId } from "./reserved-ids.ts";
import { openSlotCount } from "./store.ts";

export const confirmOrderInput = previewOrderInput.extend({
  snapshot_id: z.number().int().positive(),
  snapshot_hash: hash,
});

const frozenPlanSummary = z.strictObject({
  number: z.number(),
  line_ids: z.array(z.string()),
  plan_hash: hash,
});

export const confirmOrderOutput = z.strictObject({
  freeze_id: z.number(),
  plans: z.array(frozenPlanSummary),
});

function overlapsFrozen(text: string, keys: ReadonlySet<string>) {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return true;
  }
  const plan = groceryPlan.safeParse(stored);
  return !plan.success || touches(plan.data).some((key) => keys.has(key));
}

export async function confirmGroceryOrder(
  context: SetupContext,
  input: z.output<typeof confirmOrderInput>,
) {
  if (!(context.freezeEnabled ?? linkedFreezeShipped))
    throw new OperationError(409, "grocery_freeze_disabled");
  const fetched = await fetchSnapshotReads(
    context,
    input.snapshot_id,
    input.snapshot_hash,
  );
  const { row } = fetched;
  if (
    input.issuer !== row.issuer ||
    input.source_order_id !== row.source_order_id ||
    input.expected_revision !== row.order_revision ||
    JSON.stringify([...input.line_ids].sort()) !== row.selected
  )
    throw new OperationError(409, "grocery_snapshot_stale");

  const { database, user_id, now } = context;
  return writeTransaction(database, (scope) => {
    const { id, plans, ...snapshot } = checkSnapshot(context, fetched);
    const {
      order_id,
      order_revision,
      snapshot_hash,
      generation,
      restore_nonce,
    } = snapshot;
    if (openSlotCount(database) + plans.length > 100)
      throw new OperationError(503, "grocery_overlaps_unbounded");
    const frozen = listFrozenPlans(database);
    for (const { plan } of plans) {
      const keys = new Set(touches(plan));
      if (
        openRequestOverlaps(database, keys, null).length ||
        frozen.some((other) => overlapsFrozen(other.plan, keys))
      )
        throw new OperationError(409, "grocery_order_overlap");
    }

    const lines = new Map(
      readOrderLines(database, { order_id }).map((line) => [
        line.source_line_id,
        line,
      ]),
    );
    const frozenPlans = plans.map((entry, index) => ({
      ...entry,
      number: index + 1,
      lines: entry.line_ids.map((sourceId) => {
        const line = lines.get(sourceId);
        if (!line) throw new OperationError(409, "grocery_order_changed");
        const [updated] = freezeOrderLine(
          database,
          { now },
          { id: line.id, revision: line.revision },
        );
        if (!updated) throw new OperationError(409, "grocery_order_changed");
        return { line_id: line.id, line_revision: updated.revision };
      }),
    }));
    if (!consumeOrderPreview(database, { id }).length)
      throw new OperationError(409, "grocery_snapshot_stale");

    const freeze = insertFreeze(database, {
      user_id,
      order_id,
      order_revision,
      preview_id: id,
      snapshot_hash,
      generation,
      restore_nonce,
      created_at: now,
    });
    if (!freeze) throw new Error("Grocery freeze insert returned no id");
    const freeze_id = freeze.id;
    afterCommit(
      scope,
      () => service(context).runFrozen(user_id),
      () => console.error("grocery_plan_changed"),
    );
    return {
      freeze_id,
      plans: frozenPlans.map(({ plan, plan_hash, line_ids, number, lines }) => {
        insertFreezePlan(database, {
          freeze_id,
          number,
          plan_hash,
          plan: canonical(plan),
          runner_id: newRunnerId(),
        });
        for (const line of lines) {
          insertFreezeLine(database, {
            freeze_id,
            plan_number: number,
            ...line,
          });
        }
        return { number, line_ids, plan_hash };
      }),
    };
  });
}
