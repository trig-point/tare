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
import { removeBatchLine } from "../queries/grocery/remove-batch-line.ts";
import { revokeBatchLease } from "../queries/grocery/revoke-batch-lease.ts";
import { selectBatch } from "../queries/grocery/select-batch.ts";
import { selectOwnerBatch } from "../queries/grocery/select-owner-batch.ts";
import { updateBatchDraft } from "../queries/grocery/update-batch-draft.ts";
import { updateBatchHeader } from "../queries/grocery/update-batch-header.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { selectFood } from "../queries/select-food.ts";
import type { BarcodeFormat } from "./barcode.ts";
import {
  dateBlocker,
  evidenceSchema,
  lineKeys,
  lineReadiness,
  linkingConflicts,
  stockIntentSchema,
} from "./batch-lines.ts";
import { groceryInput, openRequestOverlaps } from "./flow.ts";
import { currentNonce } from "./store.ts";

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

export const storedDraftSchema = fieldsSchema.extend(evidenceSchema.shape);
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
export const modelWritableFields = [
  "name",
  "amount",
  "purchased_date",
  "best_before_date",
  "quantity_per_serving",
] as const;
export const browserOwnedFields = [
  "barcode",
  "barcode_format",
  "food_id",
  "kcal",
  "stock_intent",
  "raw_name",
  "candidates",
  "lookup",
  "picked_source",
  "label",
  "manual_nutrients",
  "stock_confirmation",
] as const;
export const wrapperWritableFields = ["grocy_product_id"] as const;
const suggestionFields = new Set<Field>(modelWritableFields);
const wrapperFields = new Set<Field>(wrapperWritableFields);
const evidenceSources = {
  raw_name: "owned_food",
  candidates: "operator_pick",
  lookup: "operator_pick",
  picked_source: "operator_pick",
  label: "label",
  manual_nutrients: "browser",
  stock_confirmation: "browser",
} as const satisfies Record<keyof z.output<typeof evidenceSchema>, DraftSource>;

const writerSources = {
  browser: "browser",
  model: "suggestion",
  wrapper: "wrapper_match",
} as const;

type Owner = { userId: number; config: GrocyConfig };
type Timing = { clock?: Clock; timezone?: string };
const todayFor = ({ clock = systemClock, timezone = "UTC" }: Timing) =>
  wallTime(clock.now(), timezone).toISOString().slice(0, 10);
type BatchVersion = { batchId: number; batchRevision: number };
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

function snapshot(
  database: Database,
  batch: Batch,
  current: boolean,
  today: string,
) {
  const lines = listBatchLines(database, { batch_id: batch.id }).map(
    decodeLine,
  );
  const active = lines.filter(
    ({ state }) => state === "draft" || state === "ready",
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
  return {
    batch: {
      id: batch.id,
      revision: batch.revision,
      connection: current ? ("current" as const) : ("changed" as const),
      lines: lines.map((line) => {
        const food = line.draft.food_id
          ? selectFood(database, {
              id: line.draft.food_id,
              user_id: batch.user_id,
            })
          : null;
        return {
          ...line,
          ...lineReadiness(line, {
            today,
            current,
            owned: food && {
              ...food,
              provenance:
                food.provenance === "label" || food.provenance === "verified"
                  ? food.provenance
                  : "estimated",
            },
            conflicts: linkingConflicts(
              line.draft,
              active
                .filter((other) => other !== line)
                .map((other) => other.draft),
            ),
            overlaps: overlapsFor(line.draft),
          }),
        };
      }),
    },
  };
}

export function readGroceryBatch(database: Database, input: Owner & Timing) {
  const [batch] = selectOwnerBatch(database, owner(database, input));
  return batch
    ? snapshot(
        database,
        batch,
        matches(
          batch,
          connection(database, input)?.generation,
          currentNonce(database),
        ),
        todayFor(input),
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

function mergeDraft(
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
  if (!internal.success || (evidence !== undefined && writer !== "browser"))
    throw new OperationError(400, "invalid_request");
  const keys = Object.keys(parsed.data) as (keyof typeof parsed.data)[];
  if (keys.some((key) => parsed.data[key] === undefined))
    throw new OperationError(400, "invalid_request");
  const refused = (key: Field) =>
    writer === "wrapper"
      ? !wrapperFields.has(key)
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
  const lookupChanged =
    (parsed.data.name !== undefined &&
      parsed.data.name !== previous?.draft.name) ||
    (parsed.data.barcode !== undefined &&
      parsed.data.barcode?.code !== previous?.draft.barcode?.code) ||
    draft.barcode_format !== previous?.draft.barcode_format ||
    internal.data.lookup !== undefined;
  if (
    lookupChanged &&
    writer !== "browser" &&
    (previous?.draft.lookup ||
      previous?.draft.candidates ||
      previous?.draft.picked_source)
  )
    throw new OperationError(409, "grocery_field_sticky", {}, ["name"]);
  if (lookupChanged && writer === "browser") {
    for (const key of ["lookup", "candidates", "picked_source"] as const) {
      delete draft[key];
      delete provenance[key];
    }
  }
  if (
    draft.amount !== previous?.draft.amount ||
    draft.stock_intent?.stock_unit !== previous?.draft.stock_intent?.stock_unit
  ) {
    delete draft.stock_confirmation;
    delete provenance.stock_confirmation;
  }
  const { label, manual_nutrients, picked_source } = internal.data;
  for (const nutrition of [label, manual_nutrients, picked_source]) {
    if (nutrition) validateNumbers(numbersFrom(nutrition));
  }
  const replaced = label
    ? "manual_nutrients"
    : manual_nutrients
      ? "label"
      : null;
  if (replaced) {
    delete draft[replaced];
    delete provenance[replaced];
  }
  Object.assign(draft, internal.data);
  for (const key of Object.keys(
    internal.data,
  ) as (keyof typeof internal.data)[]) {
    if (internal.data[key] === undefined)
      throw new OperationError(400, "invalid_request");
    provenance[key] = evidenceSources[key];
  }
  if (
    internal.data.stock_confirmation &&
    (internal.data.stock_confirmation.amount !== draft.amount ||
      internal.data.stock_confirmation.unit !== draft.stock_intent?.stock_unit)
  )
    throw new OperationError(400, "invalid_request");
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

export function upsertBatchLine(
  database: Database,
  input: Owner &
    Timing & {
      batchId: number | null;
      batchRevision: number | null;
      line: number | null;
      lineRevision: number | null;
      writer: Writer;
      fields: unknown;
      evidence?: z.input<typeof evidenceSchema>;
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
    const identity = owner(database, input);
    const current = connection(database, input);
    const nonce = currentNonce(database);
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
        batch.revision !== input.batchRevision
      )
        changed();
      if (!matches(batch, current?.generation, nonce))
        throw new OperationError(409, "grocery_connection_changed");
    }
    if (!batch) throw new Error("Grocery batch insert returned no row");
    const key = { ...identity, batch_id: batch.id };
    const lines = listBatchLines(database, key);
    const stored = lines.find(({ number }) => number === input.line);
    if (
      (stored?.revision ?? null) !== input.lineRevision ||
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
      );
    }
    const values = mergeDraft(
      stored,
      input.writer,
      input.fields,
      input.unsafeText,
      today,
      input.evidence,
    );
    let number = stored?.number ?? 1;
    if (!stored) {
      if (lines.length >= 40)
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
    );
  });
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
      batch.revision !== input.batchRevision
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
      input.action !== "close" &&
      (open.length || lines.some(({ state }) => state === "executing"))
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
          abandonSteps(database, { now }, { request_id });
        }
      }
      for (const { number } of lines)
        closeBatchLine(
          database,
          { state: purchased.has(number) ? "finished" : "cancelled" },
          { batch_id: batch.id, number },
        );
    }
    revokeBatchLease(database, key);
    updateBatchHeader(database, { state: "closed" }, key);
    return result;
  });
}
