import { isDeepStrictEqual } from "node:util";
import type { Database } from "better-sqlite3";
import { z } from "zod";
import { wallTime } from "../calendar/time.ts";
import { scopeDatabase, writeTransaction } from "../db.ts";
import { ownedFoodInput } from "../foods/create.ts";
import { type GrocyConfig, resolveGrocyOwner } from "../grocy/config.ts";
import { systemClock } from "../home-assistant/publisher.ts";
import { numbersFrom, validateNumbers } from "../logging/schemas.ts";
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
import type { BarcodeFormat } from "./barcode.ts";
import {
  barcodeIdentity,
  confirmationInputs,
  dateBlocker,
  evidenceSchema,
  lineKeys,
  lineReadiness,
  linkingConflicts,
  stockIntentSchema,
} from "./batch-lines.ts";
import { openRequestOverlaps } from "./flow.ts";
import { groceryInput, groceryPlan } from "./proposal.ts";
import {
  currentRestore,
  groceryRequestIsCurrent,
  type readGrocery,
} from "./store.ts";

const {
  amount,
  purchased_date,
  best_before_date,
  quantity_per_serving,
  barcode,
} = groceryInput.shape;
const barcodePatterns = {
  ean_13: /^\d{13}$/,
  upc_a: /^\d{12}$/,
  ean_8: /^\d{8}$/,
  upc_e: /^[01]\d{7}$/,
} satisfies Record<BarcodeFormat, RegExp>;
export const batchLineLimit = 40;
export const fieldsSchema = z
  .strictObject({
    name: groceryInput.shape.product.options[1].shape.create.shape.name.nullable(),
    amount: amount.nullable(),
    purchased_date: purchased_date.nullable(),
    best_before_date: best_before_date.nullable(),
    quantity_per_serving: quantity_per_serving.nullable(),
    barcode,
    barcode_format: z
      .enum(Object.keys(barcodePatterns) as BarcodeFormat[])
      .nullable(),
    food_id: groceryInput.shape.food.options[0].shape.food_id.nullable(),
    kcal: ownedFoodInput.shape.kcal.unwrap().nullable(),
    stock_intent: stockIntentSchema.nullable(),
    grocy_product_id: groceryInput.shape.product.options[0].shape.id.nullable(),
  })
  .partial();

const fingerprint = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();
export const storedDraftSchema = fieldsSchema.extend({
  ...evidenceSchema.shape,
  kcal_fingerprint: fingerprint,
  ratio_fingerprint: fingerprint,
  stock_fingerprint: fingerprint,
});
export type Draft = z.output<typeof storedDraftSchema>;
type Field = keyof Draft;
export type DraftSource =
  | "owned_food"
  | "operator_pick"
  | "label"
  | "browser"
  | "wrapper_match"
  | "suggestion";
type Provenance = Partial<Record<Field, DraftSource>>;
type Writer = "browser" | "model" | "wrapper";
const suggestionFields = new Set<Field>([
  "name",
  "amount",
  "purchased_date",
  "best_before_date",
  "quantity_per_serving",
]);
const evidenceSources = {
  raw_name: "owned_food",
  candidates: "operator_pick",
  lookup: "operator_pick",
  picked_source: "operator_pick",
  label: "label",
  manual_nutrients: "browser",
  stock_confirmation: "browser",
} as const satisfies Record<keyof z.output<typeof evidenceSchema>, DraftSource>;

const wrapperEvidence = new Set(["candidates", "lookup"]);
const writerSources = {
  browser: "browser",
  model: "suggestion",
  wrapper: "wrapper_match",
} as const;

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
type Line = ReturnType<typeof listBatchLines>[number];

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

function decodeLine(line: Line) {
  return {
    ...line,
    draft: JSON.parse(line.draft) as Draft,
    provenance: JSON.parse(line.provenance) as Provenance,
  };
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

function containsUnsafeText(
  value: unknown,
  unsafeText: (text: string) => boolean,
): boolean {
  if (typeof value === "string") return unsafeText(value);
  return (
    value !== null &&
    typeof value === "object" &&
    Object.values(value).some((entry) => containsUnsafeText(entry, unsafeText))
  );
}

const nutritionFields = ["label", "manual_nutrients", "picked_source"] as const;
const foodFields = ["food_id", ...nutritionFields] as const;

function mergeDraft(
  resolve: ReturnType<typeof resolveFood>,
  stored: Line | undefined,
  writer: Writer,
  fields: unknown,
  unsafeText: (text: string) => boolean,
  today: string,
  evidence: unknown,
) {
  const parsed = fieldsSchema.safeParse(fields);
  if (!parsed.success) throw new OperationError(400, "invalid_request");
  const internal = evidenceSchema.safeParse(evidence ?? {});
  // A lookup wrapper records what it found; picks, labels and numbers stay browser-only.
  const allowed =
    writer === "browser" ||
    (writer === "wrapper" &&
      Object.keys(evidence ?? {}).every((key) => wrapperEvidence.has(key)));
  if (!internal.success || (evidence !== undefined && !allowed))
    throw new OperationError(400, "invalid_request");
  const keys = Object.keys(parsed.data) as (keyof typeof parsed.data)[];
  if (keys.some((key) => parsed.data[key] === undefined))
    throw new OperationError(400, "invalid_request");
  const refused = (key: Field) =>
    writer === "wrapper"
      ? key !== "grocy_product_id"
      : writer === "model"
        ? !suggestionFields.has(key)
        : key === "grocy_product_id" && parsed.data[key] !== null;
  if (keys.some(refused)) throw new OperationError(400, "invalid_request");
  const previous = stored && decodeLine(stored);
  const provenance: Provenance = { ...previous?.provenance };
  // The wrapper may re-match its own earlier match; every other recorded source stays.
  const sticky = keys.filter((key) => {
    const source = provenance[key];
    return (
      source &&
      source !== "suggestion" &&
      !(writer === "wrapper" && source === "wrapper_match")
    );
  });
  if (writer !== "browser" && sticky.length)
    throw new OperationError(409, "grocery_field_sticky", {}, sticky);
  const draft = { ...previous?.draft, ...parsed.data };
  for (const key of keys) provenance[key] = writerSources[writer];
  if (
    parsed.data.barcode !== undefined &&
    parsed.data.barcode?.code !== previous?.draft.barcode?.code &&
    parsed.data.barcode_format === undefined &&
    draft.barcode_format
  ) {
    draft.barcode_format = null;
    provenance.barcode_format = "browser";
  }
  const barcodeChanged =
    barcodeIdentity(draft) !== barcodeIdentity(previous?.draft ?? {});
  const lookupChanged =
    (parsed.data.name !== undefined &&
      parsed.data.name !== previous?.draft.name) ||
    barcodeChanged ||
    internal.data.lookup !== undefined ||
    internal.data.candidates !== undefined;
  const replacesOwnLookup =
    writer !== "browser" &&
    !previous?.draft.picked_source &&
    (["lookup", "candidates"] as const).every(
      (key) =>
        previous?.draft[key] === undefined ||
        previous.provenance[key] === "wrapper_match",
    );
  if (
    lookupChanged &&
    writer !== "browser" &&
    !replacesOwnLookup &&
    (previous?.draft.lookup ||
      previous?.draft.candidates ||
      previous?.draft.picked_source)
  )
    throw new OperationError(409, "grocery_field_sticky", {}, ["name"]);
  const { stock_confirmation } = internal.data;
  const sources = nutritionFields.filter(
    (key) => internal.data[key] !== undefined,
  );
  if (sources.length + Number(parsed.data.food_id != null) > 1)
    throw new OperationError(400, "invalid_request");
  const [nutritionKey] = sources;
  const nutrition = nutritionKey && internal.data[nutritionKey];
  if (nutrition) validateNumbers(numbersFrom(nutrition));
  const previousSource = foodFields.find((key) => previous?.draft[key] != null);
  const foodSource =
    parsed.data.food_id != null ? "food_id" : (nutritionKey ?? previousSource);

  const clear = (key: Field) => {
    delete draft[key];
    delete provenance[key];
  };
  if (lookupChanged)
    for (const key of ["lookup", "candidates", "picked_source"] as const)
      clear(key);
  // The wrapper matched the old name or barcode; a browser's own pick stays.
  if (
    (barcodeChanged ||
      (parsed.data.name !== undefined &&
        parsed.data.name !== previous?.draft.name)) &&
    previous?.provenance.grocy_product_id === "wrapper_match" &&
    parsed.data.grocy_product_id === undefined
  )
    clear("grocy_product_id");
  if (barcodeChanged) {
    for (const key of ["label", "manual_nutrients", "raw_name"] as const)
      clear(key);
    if (previous?.draft.barcode) {
      clear("grocy_product_id");
      if (parsed.data.stock_intent === undefined) clear("stock_intent");
    }
    if (parsed.data.food_id === undefined) clear("food_id");
  }
  Object.assign(draft, internal.data);
  for (const key of foodFields) {
    if (key === foodSource && draft[key] != null) continue;
    if (writer === "browser") clear(key);
    else if (draft[key] != null)
      throw new OperationError(409, "grocery_field_sticky", {}, [key]);
  }

  if (
    writer !== "browser" &&
    previous?.draft.stock_confirmation &&
    draft.amount !== previous.draft.amount
  )
    throw new OperationError(409, "grocery_field_sticky", {}, [
      "stock_confirmation",
    ]);
  for (const key of Object.keys(
    internal.data,
  ) as (keyof typeof internal.data)[]) {
    if (internal.data[key] === undefined)
      throw new OperationError(400, "invalid_request");
    provenance[key] =
      writer === "wrapper" ? writerSources.wrapper : evidenceSources[key];
  }
  if (
    stock_confirmation &&
    (provenance.amount !== "browser" ||
      stock_confirmation.amount !== draft.amount ||
      stock_confirmation.unit !== draft.stock_intent?.stock_unit ||
      (stock_confirmation.unit_target &&
        !isDeepStrictEqual(
          stock_confirmation.unit_target,
          draft.stock_intent?.unit,
        )))
  )
    throw new OperationError(400, "invalid_request");
  const promoteKcal =
    !previousSource &&
    foodSource &&
    !barcodeChanged &&
    provenance.kcal === "browser" &&
    draft.kcal != null;
  if (
    writer === "browser" &&
    (parsed.data.quantity_per_serving !== undefined ||
      stock_confirmation ||
      parsed.data.kcal !== undefined ||
      promoteKcal)
  ) {
    const { owned, live, pickedBasis } = resolve(draft);
    const { fingerprint, kcalFingerprint, scanKcalFingerprint } =
      confirmationInputs({ draft, provenance }, owned, live, pickedBasis);
    if (parsed.data.kcal !== undefined)
      draft.kcal_fingerprint =
        parsed.data.kcal === null ? undefined : kcalFingerprint;
    else if (
      promoteKcal &&
      scanKcalFingerprint &&
      draft.kcal_fingerprint === scanKcalFingerprint
    )
      draft.kcal_fingerprint = kcalFingerprint;
    if (stock_confirmation) draft.stock_fingerprint = fingerprint ?? undefined;
    if (parsed.data.quantity_per_serving !== undefined)
      draft.ratio_fingerprint =
        (draft.quantity_per_serving && fingerprint) || undefined;
  }
  if (
    writer === "browser" &&
    (parsed.data.purchased_date !== undefined ||
      parsed.data.best_before_date !== undefined) &&
    dateBlocker(draft, today)
  )
    throw new OperationError(400, "invalid_request");
  const format = draft.barcode_format;
  if (
    format &&
    (!draft.barcode || !barcodePatterns[format].test(draft.barcode.code))
  )
    throw new OperationError(400, "invalid_request");
  if (containsUnsafeText(draft, unsafeText))
    throw new OperationError(400, "grocery_text_refused");
  return {
    draft: JSON.stringify(draft),
    provenance: JSON.stringify(provenance),
    barcode_format: format ?? null,
  };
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
