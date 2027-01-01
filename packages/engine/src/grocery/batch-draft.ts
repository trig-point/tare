import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ownedFoodInput } from "../foods/create.ts";
import { numbersFrom, validateNumbers } from "../logging/schemas.ts";
import { OperationError } from "../operations/registry.ts";
import type { listBatchLines } from "../queries/grocery/list-batch-lines.ts";
import type { BarcodeFormat } from "./barcode.ts";
import {
  barcodeIdentity,
  confirmationInputs,
  dateBlocker,
  evidenceSchema,
  stockIntentSchema,
} from "./batch-lines.ts";
import type { resolveFood } from "./batch-store.ts";
import { groceryInput } from "./proposal.ts";

type Line = ReturnType<typeof listBatchLines>[number];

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
export type Writer = "browser" | "model" | "wrapper";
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

export function decodeLine(line: Line) {
  return {
    ...line,
    draft: JSON.parse(line.draft) as Draft,
    provenance: JSON.parse(line.provenance) as Provenance,
  };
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

function parseDraftInput(writer: Writer, fields: unknown, evidence: unknown) {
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
  return { parsed, internal, keys };
}

type ParsedDraft = ReturnType<typeof parseDraftInput>["parsed"];
type FoodSource = (typeof foodFields)[number] | undefined;

function updateFingerprints({
  resolve,
  previousSource,
  foodSource,
  barcodeChanged,
  provenance,
  draft,
  writer,
  parsed,
  stock_confirmation,
}: {
  resolve: ReturnType<typeof resolveFood>;
  previousSource: FoodSource;
  foodSource: FoodSource;
  barcodeChanged: boolean;
  provenance: Provenance;
  draft: Draft;
  writer: Writer;
  parsed: ParsedDraft;
  stock_confirmation: z.output<typeof evidenceSchema>["stock_confirmation"];
}) {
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
}

function validateDraft(
  writer: Writer,
  parsed: ParsedDraft,
  draft: Draft,
  today: string,
  unsafeText: (text: string) => boolean,
) {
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
  return format;
}

export function mergeDraft(
  resolve: ReturnType<typeof resolveFood>,
  stored: Line | undefined,
  writer: Writer,
  fields: unknown,
  unsafeText: (text: string) => boolean,
  today: string,
  evidence: unknown,
) {
  const { parsed, internal, keys } = parseDraftInput(writer, fields, evidence);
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
  updateFingerprints({
    resolve,
    previousSource,
    foodSource,
    barcodeChanged,
    provenance,
    draft,
    writer,
    parsed,
    stock_confirmation,
  });
  const format = validateDraft(writer, parsed, draft, today, unsafeText);
  return {
    draft: JSON.stringify(draft),
    provenance: JSON.stringify(provenance),
    barcode_format: format ?? null,
  };
}
