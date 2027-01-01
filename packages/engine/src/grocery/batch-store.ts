import type { Database } from "better-sqlite3";
import { z } from "zod";
import { wallTime } from "../calendar/time.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { type GrocyConfig, resolveGrocyOwner } from "../grocy/config.ts";
import { systemClock } from "../home-assistant/publisher.ts";
import { OperationError } from "../operations/registry.ts";
import { abandonRequest } from "../queries/grocery/abandon-request.ts";
import { abandonSteps } from "../queries/grocery/abandon-steps.ts";
import { closeBatchLine } from "../queries/grocery/close-batch-line.ts";
import { deleteBatchDrafts } from "../queries/grocery/delete-batch-drafts.ts";
import { insertBatch } from "../queries/grocery/insert-batch.ts";
import { insertBatchLine } from "../queries/grocery/insert-batch-line.ts";
import { listBatchLines } from "../queries/grocery/list-batch-lines.ts";
import { listBatchReservations } from "../queries/grocery/list-batch-reservations.ts";
import { listSteps } from "../queries/grocery/list-steps.ts";
import { markPurchaseUnverified } from "../queries/grocery/mark-purchase-unverified.ts";
import { readBindingToken } from "../queries/grocery/read-binding-token.ts";
import { readRequestById } from "../queries/grocery/read-request-by-id.ts";
import { redraftBatchLine } from "../queries/grocery/redraft-batch-line.ts";
import { removeBatchLine } from "../queries/grocery/remove-batch-line.ts";
import { revokeBatchLease } from "../queries/grocery/revoke-batch-lease.ts";
import { selectBatch } from "../queries/grocery/select-batch.ts";
import { selectOwnerBatch } from "../queries/grocery/select-owner-batch.ts";
import { updateBatchDraft } from "../queries/grocery/update-batch-draft.ts";
import { updateBatchHeader } from "../queries/grocery/update-batch-header.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectSourceFood } from "../queries/select-source-food.ts";
import {
  type Draft,
  decodeLine,
  type fieldsSchema,
  mergeDraft,
  type Writer,
} from "./batch-draft.ts";
import {
  type evidenceSchema,
  lineKeys,
  lineReadiness,
  linkingConflicts,
} from "./batch-lines.ts";
import { openRequestOverlaps } from "./flow.ts";
import { groceryPlan } from "./proposal.ts";
import {
  currentRestore,
  groceryRequestIsCurrent,
  type readGrocery,
} from "./store.ts";

export const batchLineLimit = 40;
type Owner = { userId: number; config: GrocyConfig };
type Timing = { clock?: Clock; timezone?: string };
const todayFor = ({ clock = systemClock, timezone = "UTC" }: Timing) =>
  wallTime(clock.now(), timezone).toISOString().slice(0, 10);
export const batchRevisionSchema = z.union([
  z.number().int().nonnegative(),
  z.string().regex(/^[0-9a-f]{32}:(0|[1-9][0-9]{0,15})$/),
]);
type Revision = z.output<typeof batchRevisionSchema>;
type Restore = ReturnType<typeof currentRestore>;
type BatchVersion = { batchId: number; batchRevision: Revision };

function revisionInRestore(revision: number, restore: Restore): Revision {
  return restore.restored_at === null
    ? revision
    : `${restore.nonce}:${revision}`;
}
type Clock = { now(): Date };
type Batch = NonNullable<ReturnType<typeof selectBatch>>;

function owner(database: Database, { config, userId }: Owner) {
  if (resolveGrocyOwner(database, config) !== userId)
    throw new OperationError(404, "grocery_not_found");
  return { user_id: userId };
}

function connection(database: Database, { config, userId }: Owner) {
  const row = readConnection(database);
  return row &&
    !row.reset_required &&
    row.user_id === userId &&
    row.url === config.url &&
    row.username === config.username
    ? row
    : null;
}

function matches(batch: Batch, generation: number | undefined, nonce: string) {
  return batch.generation === generation && batch.restore_nonce === nonce;
}

function changed(): never {
  throw new OperationError(409, "grocery_batch_changed");
}

function busy(): never {
  throw new OperationError(409, "grocery_batch_busy");
}

export function resolveFood(
  database: Database,
  { user_id, generation }: Batch,
) {
  const scope = { user_id, generation };
  const read = (id: number) => {
    const owned = selectFood(database, { id, user_id });
    return {
      owned,
      live: owned && readBindingToken(database, { ...scope, reference_id: id }),
    };
  };
  const cache = new Map<number, ReturnType<typeof read>>();
  return ({ food_id, picked_source }: Draft) => {
    const pickedBasis = picked_source
      ? (selectSourceFood(database, { id: picked_source.source_food_id }) ??
        undefined)
      : undefined;
    if (!food_id) return { owned: null, live: null, pickedBasis };
    const resolved = cache.get(food_id) ?? read(food_id);
    cache.set(food_id, resolved);
    return { ...resolved, pickedBasis };
  };
}

function snapshot(
  database: Database,
  batch: Batch,
  current: boolean,
  today: string,
  restore: Restore,
) {
  const lines = listBatchLines(database, { batch_id: batch.id }).map(
    decodeLine,
  );
  const active = lines.filter(
    ({ state }) =>
      state === "draft" || state === "ready" || state === "executing",
  );
  const overlapsFor = (draft: Draft) => {
    const keys = lineKeys(draft);
    if (!keys.length) return [];
    try {
      return openRequestOverlaps(database, new Set(keys), null);
    } catch (error) {
      if (
        error instanceof OperationError &&
        error.code === "grocery_overlaps_unbounded"
      )
        return ["unbounded"];
      throw error;
    }
  };
  const resolve = resolveFood(database, batch);
  return {
    batch: {
      id: batch.id,
      revision: revisionInRestore(batch.revision, restore),
      connection: current ? ("current" as const) : ("changed" as const),
      lines: lines.map((line) => {
        const { draft } = line;
        return {
          ...line,
          revision: revisionInRestore(line.revision, restore),
          ...lineReadiness(line, {
            today,
            current,
            ...resolve(draft),
            conflicts: linkingConflicts(
              draft,
              active
                .filter((other) => other !== line)
                .map((other) => other.draft),
            ),
            overlaps: overlapsFor(draft),
          }),
        };
      }),
    },
  };
}

export function readGroceryBatch(database: Database, input: Owner & Timing) {
  const restore = currentRestore(database);
  const [batch] = selectOwnerBatch(database, owner(database, input));
  return batch
    ? snapshot(
        database,
        batch,
        matches(batch, connection(database, input)?.generation, restore.nonce),
        todayFor(input),
        restore,
      )
    : { batch: null };
}

function openBatch(
  database: Database,
  input: Owner & {
    batchId: number | null;
    batchRevision: Revision | null;
    line: number | null;
  },
) {
  const identity = owner(database, input);
  const current = connection(database, input);
  const restore = currentRestore(database);
  const { nonce } = restore;
  let batch: Batch | null;
  if (input.batchId === null) {
    if (input.batchRevision !== null || input.line !== null) changed();
    if (!current) throw new OperationError(503, "pantry_reset_required");
    try {
      batch = insertBatch(database, {
        ...identity,
        generation: current.generation,
        restore_nonce: nonce,
      });
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE")
        changed();
      throw error;
    }
  } else {
    batch = selectBatch(database, { ...identity, batch_id: input.batchId });
    if (
      !batch ||
      batch.state !== "active" ||
      revisionInRestore(batch.revision, restore) !== input.batchRevision
    )
      changed();
    if (!matches(batch, current?.generation, nonce))
      throw new OperationError(409, "grocery_connection_changed");
  }
  if (!batch) throw new Error("Grocery batch insert returned no row");
  return { identity, restore, batch };
}

/** Adds every receipt line as a model suggestion in one transaction: any refusal leaves the batch untouched. */
export function addReceiptLines(
  database: Database,
  input: Owner &
    Timing & {
      batchId: number | null;
      batchRevision: Revision | null;
      lines: z.input<typeof fieldsSchema>[];
      unsafeText: (text: string) => boolean;
    },
) {
  const today = todayFor(input);
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    const { identity, restore, batch } = openBatch(database, {
      ...input,
      line: null,
    });
    const existing = listBatchLines(database, {
      ...identity,
      batch_id: batch.id,
    });
    if (existing.length + input.lines.length > batchLineLimit)
      throw new OperationError(409, "grocery_batch_full");
    const resolve = resolveFood(database, batch);
    const taken = new Set(existing.map(({ number }) => number));
    let number = 0;
    for (const fields of input.lines) {
      do number++;
      while (taken.has(number));
      insertBatchLine(database, { batch_id: batch.id, number });
      updateBatchDraft(
        database,
        mergeDraft(
          resolve,
          undefined,
          "model",
          fields,
          input.unsafeText,
          today,
          undefined,
        ),
        { batch_id: batch.id, number },
      );
    }
    updateBatchHeader(
      database,
      { state: "active" },
      {
        ...identity,
        batch_id: batch.id,
      },
    );
    return snapshot(
      database,
      { ...batch, revision: batch.revision + 1 },
      true,
      today,
      restore,
    );
  });
}

export function upsertBatchLine(
  database: Database,
  input: Owner &
    Timing & {
      batchId: number | null;
      batchRevision: Revision | null;
      line: number | null;
      lineRevision: Revision | null;
      writer: Writer;
      fields: unknown;
      evidence?:
        | z.input<typeof evidenceSchema>
        | ((draft: Draft) => z.input<typeof evidenceSchema>);
      remove?: boolean;
      unsafeText: (text: string) => boolean;
    },
) {
  if (
    input.remove &&
    (input.writer !== "browser" ||
      input.batchId === null ||
      input.line === null)
  )
    throw new OperationError(400, "invalid_request");
  const today = todayFor(input);
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    const { identity, restore, batch } = openBatch(database, input);
    const key = { ...identity, batch_id: batch.id };
    const lines = listBatchLines(database, key);
    const stored = lines.find(({ number }) => number === input.line);
    if (
      (stored ? revisionInRestore(stored.revision, restore) : null) !==
        input.lineRevision ||
      (input.line !== null && !stored)
    )
      changed();
    if (stored && stored.state !== "draft")
      throw new OperationError(409, "grocery_line_locked");
    if (input.remove) {
      if (
        input.line === null ||
        !removeBatchLine(database, { batch_id: batch.id, number: input.line })
          .length
      )
        throw new OperationError(409, "grocery_line_locked");
      updateBatchHeader(database, { state: "active" }, key);
      return snapshot(
        database,
        { ...batch, revision: batch.revision + 1 },
        true,
        today,
        restore,
      );
    }
    const values = mergeDraft(
      resolveFood(database, batch),
      stored,
      input.writer,
      input.fields,
      input.unsafeText,
      today,
      typeof input.evidence === "function"
        ? input.evidence(stored ? decodeLine(stored).draft : {})
        : input.evidence,
    );
    let number = stored?.number ?? 1;
    if (!stored) {
      if (lines.length >= batchLineLimit)
        throw new OperationError(409, "grocery_batch_full");
      for (const line of lines) {
        if (line.number !== number) break;
        number++;
      }
      insertBatchLine(database, { batch_id: batch.id, number });
    }
    updateBatchDraft(database, values, { batch_id: batch.id, number });
    updateBatchHeader(database, { state: "active" }, key);
    return snapshot(
      database,
      { ...batch, revision: batch.revision + 1 },
      true,
      today,
      restore,
    );
  });
}

export function redraftRecoveredLine(
  database: Database,
  key: { user_id: number; batch_id: number; number: number },
  request: NonNullable<ReturnType<typeof readGrocery>>,
  proof: string,
  timing: Timing,
  unsafeText: (text: string) => boolean,
) {
  const batch = selectBatch(database, key);
  const line = listBatchLines(database, key).find(
    ({ number }) => number === key.number,
  );
  const draft = line && decodeLine(line).draft;
  if (!batch || !line || !draft?.stock_intent) changed();
  const plan = groceryPlan.parse(JSON.parse(request.request.plan));
  const target = <Kind extends "unit" | "location" | "product">(kind: Kind) => {
    const objectId = request.steps.find(
      (step) =>
        step.kind === kind &&
        (step.state === "confirmed" || step.state === "adopted"),
    )?.object_id;
    return objectId ? { id: objectId } : plan[kind];
  };
  const stock_intent = {
    ...draft.stock_intent,
    unit: target("unit"),
    location: target("location"),
    product: target("product"),
  };
  const stock = draft.stock_confirmation;
  const values = mergeDraft(
    resolveFood(database, batch),
    line,
    "browser",
    {
      food_id: request.request.food_id,
      stock_intent,
      kcal: null,
      quantity_per_serving: plan.quantity_per_serving,
    },
    unsafeText,
    todayFor(timing),
    stock
      ? { stock_confirmation: { ...stock, unit_target: stock_intent.unit } }
      : undefined,
  );
  const provenance = { ...JSON.parse(values.provenance), stock_add: proof };
  if (
    !redraftBatchLine(
      database,
      { ...values, provenance: JSON.stringify(provenance) },
      key,
    ).changes
  )
    changed();
}

export function reconcileGroceryLine(
  database: Database,
  input: Owner &
    Timing &
    BatchVersion & {
      line: number;
      lineRevision: Revision;
      evidence: "closure" | "purchase_recorded";
      executeInFlight: () => boolean;
    },
) {
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    if (resolveGrocyOwner(database, input.config) !== input.userId)
      throw new OperationError(403, "forbidden");
    const key = { user_id: input.userId, batch_id: input.batchId };
    const restore = currentRestore(database);
    const batch = selectBatch(database, key);
    if (
      !batch ||
      batch.state !== "active" ||
      revisionInRestore(batch.revision, restore) !== input.batchRevision
    )
      changed();
    const line = listBatchLines(database, key).find(
      ({ number }) => number === input.line,
    );
    if (
      !line ||
      revisionInRestore(line.revision, restore) !== input.lineRevision
    )
      changed();
    if (input.executeInFlight()) busy();
    const requests = listBatchReservations(database, key).filter(
      ({ line_number }) => line_number === line.number,
    );
    if (
      requests.some(
        ({ request_state }) =>
          request_state === "open" || request_state === "binding_pending",
      )
    )
      busy();
    const purchase = input.evidence === "purchase_recorded";
    if (
      !line.restore_hold ||
      purchase !== requests.some(({ purchased }) => purchased) ||
      (!purchase &&
        requests.some(
          ({ request_id }) =>
            request_id !== null &&
            listSteps(database, { request_id }).some(
              ({ state }) => state === "sending" || state === "uncertain",
            ),
        ))
    )
      throw new OperationError(409, "grocery_line_locked");
    const outcome = { state: purchase ? "finished" : "cancelled", settle: 1 };
    const settled = closeBatchLine(database, outcome, {
      ...outcome,
      batch_id: batch.id,
      number: line.number,
    });
    if (!settled.changes) throw new OperationError(409, "grocery_line_locked");
    updateBatchHeader(database, { state: "active" }, key);
    return snapshot(
      database,
      { ...batch, revision: batch.revision + 1 },
      matches(batch, connection(database, input)?.generation, restore.nonce),
      todayFor(input),
      restore,
    );
  });
}

export function closeBatch(
  database: Database,
  key: { batch_id: number; user_id: number },
) {
  revokeBatchLease(database, key);
  updateBatchHeader(database, { state: "closed" }, key);
}

export function endGroceryBatch(
  database: Database,
  input: Owner &
    BatchVersion & {
      action: "discard" | "cancel" | "close";
      executeInFlight: () => boolean;
      clock: Clock;
    },
) {
  const inFlight = input.executeInFlight();
  return writeTransaction(database, (scope) => {
    const database = scopeDatabase(scope);
    const key = { ...owner(database, input), batch_id: input.batchId };
    const restore = currentRestore(database);
    const batch = selectBatch(database, key);
    const result = {
      batch_id: input.batchId,
      state:
        input.action === "discard"
          ? ("discarded" as const)
          : ("closed" as const),
    };
    if (batch?.state === "closed" && input.action === "close") return result;
    if (
      !batch ||
      batch.state !== "active" ||
      revisionInRestore(batch.revision, restore) !== input.batchRevision
    )
      changed();
    if (inFlight) busy();

    const lines = listBatchLines(database, key);
    const reservations = listBatchReservations(database, key);
    const open = reservations.filter(
      ({ request_state }) =>
        request_state === "open" || request_state === "binding_pending",
    );
    if (
      input.action === "close"
        ? open.some(({ request_id }) => {
            if (request_id === null) return false;
            const request = readRequestById(database, { id: request_id });
            return (
              request &&
              connection(database, input) &&
              groceryRequestIsCurrent(database, request, restore.nonce) &&
              listSteps(database, { request_id }).some(
                ({ kind, state, stock_marker }) =>
                  kind === "stock_add" &&
                  state === "uncertain" &&
                  stock_marker !== null,
              )
            );
          })
        : open.length || lines.some(({ state }) => state === "executing")
    )
      busy();
    if (input.action === "discard") {
      if (
        reservations.length ||
        lines.some(({ state }) => state !== "draft" && state !== "ready")
      )
        throw new OperationError(409, "grocery_batch_kept");
      // Keep the header so SQLite cannot reuse its identity for a later draft.
      deleteBatchDrafts(database, key);
    } else {
      const purchased = new Set(
        reservations
          .filter((row) => row.purchased)
          .map((row) => row.line_number),
      );
      if (input.action === "close") {
        const now = input.clock.now().toISOString();
        for (const { request_id } of open) {
          if (
            request_id === null ||
            !abandonRequest(database, { now }, { id: request_id }).length
          )
            busy();
          markPurchaseUnverified(database, { request_id });
          abandonSteps(database, { now }, { request_id });
        }
      }
      for (const { number } of lines) {
        const outcome = {
          state: purchased.has(number) ? "finished" : "cancelled",
          settle: 0,
        };
        closeBatchLine(database, outcome, {
          ...outcome,
          batch_id: batch.id,
          number,
        });
      }
    }
    closeBatch(database, key);
    return result;
  });
}
