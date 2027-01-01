import type { Database } from "better-sqlite3";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { ownedFoodValues } from "../foods/create.ts";
import { resolveGrocyOwner } from "../grocy/config.ts";
import {
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { freezeBatchLine } from "../queries/grocery/freeze-batch-line.ts";
import { reserveBatchLine } from "../queries/grocery/reserve-batch-line.ts";
import { selectBatch } from "../queries/grocery/select-batch.ts";
import { updateBatchHeader } from "../queries/grocery/update-batch-header.ts";
import { confirmationInputs, predecessorKeys } from "./batch-lines.ts";
import {
  type batchRevisionSchema,
  readGroceryBatch,
  resolveFood,
} from "./batch-store.ts";
import { canonical, type GroceryService } from "./flow.ts";
import { type GrocyMemo, replayGrocy, runGrocy } from "./grocy-reads.ts";
import { groceryInput, groceryPlan } from "./proposal.ts";

import { newRunnerId } from "./reserved-ids.ts";

type BatchInput = Parameters<typeof readGroceryBatch>[1] & {
  grocery: GroceryService;
  batchId: number;
  batchRevision: typeof batchRevisionSchema._output;
  options?: OperationOptions;
};

function notReady(): never {
  throw new OperationError(409, "grocery_batch_not_ready");
}

export function readVersionedBatch(database: Database, input: BatchInput) {
  if (resolveGrocyOwner(database, input.config) !== input.userId)
    throw new OperationError(403, "forbidden");
  const { batch } = readGroceryBatch(database, input);
  if (
    !batch ||
    batch.id !== input.batchId ||
    batch.revision !== input.batchRevision
  )
    throw new OperationError(409, "grocery_batch_changed");
  return batch;
}

function* freezeReads(database: Database, input: BatchInput) {
  const batch = readVersionedBatch(database, input);
  const drafts = batch.lines.filter(({ state }) => state === "draft");
  if (
    batch.connection !== "current" ||
    batch.lines.some(({ restore_hold }) => restore_hold) ||
    !drafts.length ||
    drafts.some(({ eligible }) => !eligible)
  )
    notReady();
  const key = { user_id: input.userId, batch_id: batch.id };
  const header = selectBatch(database, key);
  if (!header) notReady();
  const resolve = resolveFood(database, header);
  const first = new Map<string, number>();
  for (const line of batch.lines.filter(
    ({ state }) => state === "ready" || state === "executing",
  )) {
    for (const shared of predecessorKeys(line.draft))
      if (!first.has(shared)) first.set(shared, line.number);
  }
  const frozen = [];
  for (const line of drafts) {
    const { draft, number } = line;
    const { owned, live, pickedBasis } = resolve(draft);
    const { food, overrideKcal, kcal } = confirmationInputs(
      line,
      owned,
      live,
      pickedBasis,
    );
    const intent = draft.stock_intent;
    if (
      !food?.serving_size ||
      !food.serving_unit ||
      !intent ||
      typeof kcal !== "number"
    )
      notReady();
    const request = groceryInput.parse({
      food: draft.food_id
        ? { food_id: draft.food_id }
        : {
            create: ownedFoodValues({
              ...food,
              serving_size: food.serving_size,
              serving_unit: food.serving_unit,
              kcal,
              ...(overrideKcal ? { kcal_low: null, kcal_high: null } : {}),
              provenance:
                (food.provenance === "label" ||
                  food.provenance === "verified") &&
                !overrideKcal
                  ? "label"
                  : "estimated",
            }),
          },
      unit: intent.unit,
      location: intent.location,
      product: intent.product,
      barcode: draft.barcode ?? null,
      amount: draft.amount,
      purchased_date: line.purchased_date,
      best_before_date: draft.best_before_date,
      quantity_per_serving: draft.quantity_per_serving,
    });
    const options = groceryPlan.shape.barcode
      .unwrap()
      .shape.format.parse(draft.barcode_format ?? undefined);
    const proposal = yield* input.grocery.proposalReads(input.userId, request, {
      ...input.options,
      trustedBarcodeFormat: options,
    });
    if (!proposal.plan)
      throw new OperationError(
        409,
        proposal.issues[0]?.code ?? "grocery_batch_not_ready",
      );
    const predecessors = new Set<number>();
    for (const shared of predecessorKeys(draft)) {
      const earlier = first.get(shared);
      if (earlier === undefined) first.set(shared, number);
      else if (earlier > number) notReady();
      else if (earlier !== number) predecessors.add(earlier);
    }
    frozen.push({
      number,
      revision: line.revision,
      plan: canonical(proposal.plan),
      predecessors: JSON.stringify([...predecessors]),
    });
  }
  return frozen;
}

export async function confirmGroceryBatch(
  database: Database,
  input: BatchInput,
) {
  const memo: GrocyMemo = new Map();
  const planned = await runGrocy(freezeReads(database, input), memo);
  input.options?.signal?.throwIfAborted();
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    const frozen = replayGrocy(freezeReads(database, input), memo);
    if (JSON.stringify(planned) !== JSON.stringify(frozen))
      throw new OperationError(409, "grocery_snapshot_stale");
    const key = { user_id: input.userId, batch_id: input.batchId };
    for (const { number, plan, predecessors } of frozen) {
      if (
        !freezeBatchLine(database, { plan, predecessors }, { ...key, number })
          .changes
      )
        notReady();
      reserveBatchLine(database, {
        ...key,
        line_number: number,
        mutation_id: newRunnerId(),
      });
    }
    updateBatchHeader(database, { state: "active" }, key);
    return readGroceryBatch(database, input);
  });
}
