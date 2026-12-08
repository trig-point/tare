import { z } from "zod";
import { api } from "./api.ts";
import type { BarcodeScan } from "./barcode.ts";

const id = z.number().int().positive();
const revision = z.union([z.number().int().nonnegative(), z.string()]);
const candidateSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("off"), source_food_id: id, name: z.string() }),
  z.object({
    source: z.literal("usda"),
    fdc_id: id,
    source_food_id: id.optional(),
    name: z.string(),
  }),
]);
const serving = z.object({
  name: z.string(),
  serving_size: z.number(),
  serving_unit: z.string(),
  kcal: z.number().nullable(),
  protein_g: z.number().nullable().optional(),
  carbs_g: z.number().nullable().optional(),
  fat_g: z.number().nullable().optional(),
  fiber_g: z.number().nullable().optional(),
});
const named = z.object({ name: z.string() });
const target = z.union([z.object({ id }), z.object({ create: named })]);
const stockIntent = z.object({
  unit: z.union([
    z.object({ id }),
    z.object({ create: named.extend({ name_plural: z.string() }) }),
  ]),
  product: target,
  location: target,
  stock_unit: z.string(),
  binding: z.string().nullable(),
});
const fields = z.object({
  name: z.string().nullish(),
  amount: z.number().nullish(),
  purchased_date: z.string().nullish(),
  best_before_date: z.string().nullish(),
  quantity_per_serving: z.number().nullish(),
  stock_intent: stockIntent.nullish(),
});
const lineSchema = z.object({
  number: id,
  revision,
  state: z.enum(["draft", "ready", "executing", "finished", "cancelled"]),
  lifecycle: z.enum(["unresolved", "ambiguous", "ready"]),
  eligible: z.boolean(),
  restore_hold: z.union([z.literal(0), z.literal(1)]),
  provenance: z.record(z.string(), z.string()),
  blockers: z.array(z.string()),
  purchased_date: z.string(),
  draft: fields.extend({
    candidates: z.array(candidateSchema).optional(),
    picked_source: serving.optional(),
    label: serving.optional(),
    manual_nutrients: serving.optional(),
    barcode: z.object({ code: z.string(), amount: z.number() }).nullish(),
  }),
});
const snapshot = z.object({
  batch: z
    .object({
      id,
      revision,
      connection: z.enum(["current", "changed"]),
      withheld: z.boolean(),
      lines: z.array(lineSchema),
    })
    .nullable(),
});

export type GroceryBatch = NonNullable<z.infer<typeof snapshot>["batch"]>;
export type GroceryLine = z.infer<typeof lineSchema>;
export type Serving = z.infer<typeof serving>;

const mutationTimeoutMs = 60_000;
const path = "/api/pantry/groceries/batch";
export const groceryBatchKey = (person: number) => ["grocery-batch", person];

function parseBatch(response: unknown) {
  const { batch } = snapshot.parse(response);
  return batch?.withheld ? { ...batch, lines: [] } : batch;
}

export async function readGroceryBatch(signal?: AbortSignal) {
  return parseBatch(await api(path, { signal }));
}

type LineAction =
  | "draft"
  | "remove"
  | "scan"
  | "pick"
  | "label"
  | "nutrients"
  | "stock-unit";

export async function changeGroceryBatch(
  action: LineAction | "confirm" | "run",
  batch: GroceryBatch | null,
  line?: GroceryLine | null,
  fields?: object,
) {
  return parseBatch(
    await api(`${path}/${action}`, {
      method: "POST",
      signal: AbortSignal.timeout(mutationTimeoutMs),
      body: JSON.stringify({
        batch_id: batch?.id ?? null,
        batch_revision: batch?.revision ?? null,
        ...(action !== "confirm" ? { line: line?.number ?? null } : {}),
        ...(action !== "confirm" && action !== "run"
          ? { line_revision: line?.revision ?? null }
          : {}),
        ...fields,
      }),
    }),
  );
}

const recoverySchema = z.object({
  actions: z
    .array(
      z.enum(["candidates", "adopt", "retry_binding", "abandon", "redraft"]),
    )
    .optional(),
  step: z.object({ number: id, kind: z.string() }).nullish(),
  candidates: z
    .object({
      object_ids: z.array(id),
      transaction_ids: z.array(z.string()),
      complete: z.boolean(),
    })
    .nullish(),
  stopped: z.string().optional(),
  outcome: z
    .enum([
      "adopted",
      "not_verified",
      "cancelled",
      "purchased_unbound",
      "finished",
      "redrafted",
    ])
    .optional(),
});

export type GroceryRecovery = z.infer<typeof recoverySchema>;
export type GroceryRecoveryDecision =
  | { action: "candidates" | "retry_binding" }
  | { action: "abandon" | "redraft"; mutation_id: string }
  | ({ action: "adopt"; mutation_id: string; number: number } & (
      | { object_id: number }
      | { transaction_id: string }
    ));

export async function recoverGroceryLine(
  batch: GroceryBatch,
  line: GroceryLine,
  decision: GroceryRecoveryDecision,
) {
  const response = await api(`${path}/recovery`, {
    method: "POST",
    signal: AbortSignal.timeout(mutationTimeoutMs),
    body: JSON.stringify({
      batch_id: batch.id,
      batch_revision: batch.revision,
      line: line.number,
      line_revision: line.revision,
      decision,
    }),
  });
  return {
    batch: parseBatch(response),
    recovery: z.object({ recovery: recoverySchema }).parse(response).recovery,
  };
}

export function scanGroceryLine(
  batch: GroceryBatch,
  line: GroceryLine,
  scan: BarcodeScan,
  amount: number,
) {
  return changeGroceryBatch("scan", batch, line, {
    code: scan.value,
    format: scan.format === "unknown" ? null : scan.format,
    amount,
  });
}

export function pickGroceryLine(
  batch: GroceryBatch,
  line: GroceryLine,
  candidate: z.infer<typeof candidateSchema>,
) {
  const { source, source_food_id } = candidate;
  const choice =
    candidate.source === "usda" && source_food_id === undefined
      ? { source, fdc_id: candidate.fdc_id }
      : { source, source_food_id };
  return changeGroceryBatch("pick", batch, line, { choice });
}

export function saveGroceryNutrition(
  batch: GroceryBatch,
  line: GroceryLine,
  mode: "label" | "nutrients",
  serving: Serving,
) {
  return changeGroceryBatch(mode, batch, line, {
    ...serving,
    ...(mode === "label" ? { source: "Nutrition label" } : {}),
  });
}

export function confirmGroceryUnit(batch: GroceryBatch, line: GroceryLine) {
  const intent = line.draft.stock_intent;
  if (!intent) throw new Error("Missing stock unit");
  const unit =
    "id" in intent.unit
      ? { id: intent.unit.id, name: intent.stock_unit }
      : intent.unit;
  return changeGroceryBatch("stock-unit", batch, line, { unit });
}

/** Reads a receipt (new lines) or a label (one line's nutrition) and returns the updated batch. */
export async function photoGroceryBatch(
  kind: "receipt" | "label",
  batch: GroceryBatch | null,
  line: GroceryLine | null,
  image: Blob,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (batch) {
    query.set("batch_id", String(batch.id));
    query.set("batch_revision", String(batch.revision));
  }
  if (kind === "label") {
    if (!batch || !line) throw new Error("Missing line");
    query.set("line", String(line.number));
    query.set("line_revision", String(line.revision));
  }
  const text = query.toString();
  const suffix = text ? `?${text}` : "";
  return parseBatch(
    await api(`${path}/photo/${kind}${suffix}`, {
      method: "POST",
      headers: { "Content-Type": image.type },
      body: image,
      signal: signal ?? AbortSignal.timeout(mutationTimeoutMs),
    }),
  );
}
