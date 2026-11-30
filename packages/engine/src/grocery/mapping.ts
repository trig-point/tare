import type { Database } from "better-sqlite3";
import { caseFold } from "unicode-case-folding";
import { z } from "zod";
import { writeTransaction } from "../db.ts";
import type { createGroceryClient } from "../grocy/grocery.ts";
import {
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { mappingInsert } from "../queries/grocery/mapping-insert.ts";
import {
  type MappingLatestResult,
  mappingLatest,
} from "../queries/grocery/mapping-latest.ts";
import { mappingReplay } from "../queries/grocery/mapping-replay.ts";
import { readBinding } from "../queries/pantry/read-binding.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { type BarcodeFormat, groceryBarcode } from "./barcode.ts";
import type { groceryPlan } from "./flow.ts";
import { strictBarcodeKey } from "./mapping-key.ts";
import { currentNonce, readGrocery } from "./store.ts";

export const stockPerUnitScale = 1_000_000;

const barcodeKey = z.strictObject({
  kind: z.literal("barcode"),
  code: z.string().regex(/^[0-9A-Za-z]{1,48}$/),
});
const storeKey = z.strictObject({
  kind: z.literal("store"),
  issuer: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(40),
  productId: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => value.trim().length > 0),
});
const keySchema = z.discriminatedUnion("kind", [barcodeKey, storeKey]);
const packText = z.string().max(240);
const lookupSchema = z.discriminatedUnion("kind", [
  barcodeKey,
  storeKey.extend({ packText }),
]);
const detailsSchema = z.strictObject({
  key: keySchema,
  storeUnit: z.string().trim().min(1).max(100),
  stockPerUnitMicros: z.number().int().positive(),
  shelfLifeDays: z.number().int().nonnegative().nullable(),
  packText,
  barcodeAmount: z.number().positive().nullable(),
});
const saveSchema = detailsSchema.extend({ requestMutationId: z.uuid() });
const barcodeFormat = z.enum(["upc_e", "upc_a", "ean_8", "ean_13"]);
const savedDetails = detailsSchema.extend({
  format: barcodeFormat.nullable(),
  planned: z
    .strictObject({ code: z.string(), format: barcodeFormat.nullable() })
    .nullable(),
});
type Mapping = MappingLatestResult;
type Plan = z.output<typeof groceryPlan>;
type Lookup = z.input<typeof lookupSchema>;
type Save = z.input<typeof saveSchema>;

function mappingKey(key: z.output<typeof keySchema>, format?: BarcodeFormat) {
  if (key.kind === "store")
    return JSON.stringify(["store", key.issuer, key.productId]);
  const result = strictBarcodeKey(key.code, format);
  if (result.kind === "refused") throw new OperationError(400, result.reason);
  if (result.kind === "exact")
    throw new OperationError(400, "barcode_not_retail");
  return JSON.stringify(["barcode", result.key]);
}

function bindingDrift(
  database: Database,
  expected: {
    user_id: number;
    generation: number;
    food_id: number;
    product_id: number;
    stock_unit_id: number;
    quantity_per_serving: number;
  },
) {
  const [binding] = readBinding(database, {
    user_id: expected.user_id,
    generation: expected.generation,
    reference_kind: "food",
    reference_id: expected.food_id,
  });
  if (binding?.status !== "valid") return "binding_status";
  if (binding.product_id !== expected.product_id) return "product_changed";
  if (binding.stock_unit_id !== expected.stock_unit_id)
    return "stock_unit_changed";
  if (binding.quantity_per_serving !== expected.quantity_per_serving)
    return "serving_conversion_changed";
  return null;
}

const normalizePack = (text: string) =>
  caseFold(text.normalize("NFC").trim().replace(/\s+/gu, " ")).normalize("NFC");
const stale = (reason: string) => ({ kind: "stale", reason }) as const;
const foundMapping = (mapping: Mapping) =>
  ({
    kind: "mapped",
    foodId: mapping.food_id,
    productId: mapping.product_id,
    stockUnitId: mapping.stock_unit_id,
    quantityPerServing: mapping.quantity_per_serving,
    details: savedDetails.parse(JSON.parse(mapping.details)),
  }) as const;

export function createGroceryMappingService({
  database,
  client,
  admit,
  parsePlan,
  singleVariantVerified = () => false,
}: {
  database: Database;
  client: Pick<ReturnType<typeof createGroceryClient>, "barcodeRows">;
  admit: (userId: number) => void;
  parsePlan: (text: string) => Plan;
  singleVariantVerified?: (issuer: string, productId: string) => boolean;
}) {
  function saveMapping(
    userId: number,
    input: Save,
    options?: OperationOptions,
  ) {
    admit(userId);
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) throw new OperationError(400, "mapping_invalid");
    const { requestMutationId, ...details } = parsed.data;
    const format =
      details.key.kind === "barcode"
        ? options?.trustedBarcodeFormat
        : undefined;
    const mapping_key = mappingKey(details.key, format);
    if ((details.key.kind === "barcode") !== (details.barcodeAmount !== null))
      throw new OperationError(400, "mapping_invalid");

    return writeTransaction(database, () => {
      const entry = readGrocery(database, userId, requestMutationId);
      if (entry?.request.state !== "completed")
        throw new OperationError(409, "grocery_not_completed");
      const { request, steps } = entry;
      const connection = readConnection(database);
      if (
        !connection ||
        connection.reset_required ||
        connection.generation !== request.generation ||
        connection.user_id !== userId ||
        connection.url !== request.url ||
        connection.username !== request.username ||
        currentNonce(database) !== request.restore_nonce
      )
        throw new OperationError(409, "grocery_connection_changed");

      const plan = parsePlan(request.plan);
      const planned =
        details.key.kind === "barcode" &&
        plan.barcode &&
        groceryBarcode(plan.barcode.code, plan.barcode.format).identity ===
          groceryBarcode(details.key.code, format).identity
          ? plan.barcode
          : null;
      const serialized = JSON.stringify({
        ...details,
        format: format ?? null,
        planned: planned && {
          code: planned.code,
          format: planned.format ?? null,
        },
      });
      const replay = mappingReplay(database, {
        request_id: request.id,
        mapping_key,
      });
      if (replay) {
        if (replay.details !== serialized)
          throw new OperationError(409, "mapping_conflict");
        return foundMapping(replay);
      }

      const productId =
        "id" in plan.product
          ? plan.product.id
          : steps.find((step) => step.kind === "product")?.object_id;
      const stockUnitId =
        "id" in plan.unit
          ? plan.unit.id
          : steps.find((step) => step.kind === "unit")?.object_id;
      if (!productId || !stockUnitId)
        throw new OperationError(409, "grocery_binding_missing");
      if (planned && planned.amount !== details.barcodeAmount)
        throw new OperationError(409, "mapping_barcode_amount");
      const values = {
        request_id: request.id,
        user_id: userId,
        generation: request.generation,
        restore_nonce: request.restore_nonce,
        mapping_key,
        food_id: request.food_id,
        product_id: productId,
        stock_unit_id: stockUnitId,
        quantity_per_serving: plan.quantity_per_serving,
        details: serialized,
      };
      const reason = bindingDrift(database, values);
      if (reason) throw new OperationError(409, reason);
      mappingInsert(database, values);
      const saved = mappingReplay(database, {
        request_id: request.id,
        mapping_key,
      });
      if (!saved) throw new Error("Grocery mapping insert missing");
      return foundMapping(saved);
    });
  }

  async function lookupMapping(
    userId: number,
    input: Lookup,
    options?: OperationOptions,
  ) {
    admit(userId);
    const parsed = lookupSchema.safeParse(input);
    if (!parsed.success) throw new OperationError(400, "mapping_invalid");
    const key = parsed.data;
    const format = options?.trustedBarcodeFormat;
    const params = { user_id: userId, mapping_key: mappingKey(key, format) };
    const row = mappingLatest(database, params);
    if (!row) return { kind: "missing" } as const;

    function drift(mapping: Mapping) {
      const connection = readConnection(database);
      if (
        !connection ||
        connection.reset_required ||
        connection.user_id !== userId ||
        connection.generation !== mapping.generation ||
        currentNonce(database) !== mapping.restore_nonce
      )
        return "generation_changed";
      return bindingDrift(database, mapping);
    }

    const changed = drift(row);
    if (changed) return stale(changed);
    const mapping = foundMapping(row);
    const storedKey = mapping.details.key;
    if (key.kind === "store") {
      const scanned = normalizePack(key.packText);
      const stored = normalizePack(mapping.details.packText);
      return scanned === stored &&
        (scanned || singleVariantVerified(key.issuer, key.productId))
        ? mapping
        : stale("pack_changed");
    }
    if (storedKey.kind !== "barcode")
      throw new Error("Grocery mapping key mismatch");
    const { planned } = mapping.details;
    const forms = new Set([
      ...groceryBarcode(storedKey.code, mapping.details.format ?? undefined)
        .forms,
      ...groceryBarcode(key.code, format).forms,
      ...(planned
        ? groceryBarcode(planned.code, planned.format ?? undefined).forms
        : []),
    ]);
    let barcodeChanged = false;
    for (const form of forms) {
      const result = await client.barcodeRows(userId, form, options);
      if (result?.status !== "ok")
        throw new OperationError(503, "pantry_read_failed");
      barcodeChanged ||= result.value.some(
        (barcode) =>
          barcode.product_id !== row.product_id ||
          barcode.qu_id !== row.stock_unit_id ||
          barcode.amount !== mapping.details.barcodeAmount,
      );
    }
    const changedDuringRead = drift(row);
    if (changedDuringRead) return stale(changedDuringRead);
    if (mappingLatest(database, params)?.id !== row.id)
      return stale("mapping_changed");
    return barcodeChanged ? stale("barcode_changed") : mapping;
  }

  return { saveMapping, lookupMapping };
}
