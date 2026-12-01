import type { Database } from "better-sqlite3";
import { caseFold } from "unicode-case-folding";
import { z } from "zod";
import { writeTransaction } from "../db.ts";
import type { createGroceryClient } from "../grocy/grocery.ts";
import {
  OperationError,
  type OperationOptions,
} from "../operations/registry.ts";
import { ignoreKey as insertIgnore } from "../queries/grocery/ignore-key.ts";
import { mappingInsert } from "../queries/grocery/mapping-insert.ts";
import {
  type MappingLatestResult,
  mappingLatest,
} from "../queries/grocery/mapping-latest.ts";
import { mappingReplay } from "../queries/grocery/mapping-replay.ts";
import { readIgnoredKey } from "../queries/grocery/read-ignored-key.ts";
import { unignoreKey as deleteIgnore } from "../queries/grocery/unignore-key.ts";
import { readBinding } from "../queries/pantry/read-binding.ts";
import { readConnection } from "../queries/pantry/read-connection.ts";
import { type BarcodeFormat, groceryBarcode } from "./barcode.ts";
import type { groceryPlan } from "./flow.ts";
import { grocyRead, runGrocy } from "./grocy-reads.ts";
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
export const keySchema = z.discriminatedUnion("kind", [barcodeKey, storeKey]);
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
export const saveSchema = detailsSchema.extend({ requestMutationId: z.uuid() });
export const barcodeFormat = z.enum(["upc_e", "upc_a", "ean_8", "ean_13"]);
const savedDetails = detailsSchema.extend({
  format: barcodeFormat.nullable(),
  planned: z
    .strictObject({ code: z.string(), format: barcodeFormat.nullable() })
    .nullable(),
});
export const mappedView = z.strictObject({
  kind: z.literal("mapped"),
  foodId: z.number(),
  productId: z.number(),
  stockUnitId: z.number(),
  quantityPerServing: z.number(),
  details: savedDetails,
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

export function lineDecisionInputs(
  database: Database,
  userId: number,
  keys: readonly LineKey[],
) {
  const canonicalKeys = new Set(keys.map((key) => mappingKey(key, key.format)));
  return [...canonicalKeys].map((mapping_key) => {
    const params = { user_id: userId, mapping_key };
    const mapping = mappingLatest(database, params);
    return [
      readIgnoredKey(database, params),
      mapping,
      mapping && bindingDrift(database, mapping),
    ];
  });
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

const formatPattern = {
  upc_e: /^[01]\d{7}$/,
  ean_8: /^\d{8}$/,
  upc_a: /^\d{12}$/,
  ean_13: /^\d{13}$/,
} satisfies Record<BarcodeFormat, RegExp>;

function validateFormatChoice(
  key: z.output<typeof keySchema>,
  choice?: BarcodeFormat,
) {
  if (
    choice !== undefined &&
    (key.kind !== "barcode" ||
      !barcodeFormat.safeParse(choice).success ||
      !formatPattern[choice].test(key.code))
  )
    throw new OperationError(400, "mapping_invalid");
}

type LineKey = Lookup & { format?: BarcodeFormat };
type Evidence =
  | ReturnType<typeof foundMapping>
  | ReturnType<typeof stale>
  | { kind: "ignored" | "missing" };
const comparisonFields = [
  "foodId",
  "productId",
  "stockUnitId",
  "quantityPerServing",
] as const;
const detailFields = [
  "stockPerUnitMicros",
  "shelfLifeDays",
  "storeUnit",
] as const;
const planDetail = (
  details: z.output<typeof savedDetails>,
  field: (typeof detailFields)[number],
) =>
  field === "storeUnit" ? normalizePack(details.storeUnit) : details[field];
const held = (reason: "stale" | "keys_disagree" | "ignored_and_mapped") =>
  ({ kind: "held", reason }) as const;

export function decideMappingEvidence(evidence: readonly Evidence[]) {
  const outdated = evidence.find((result) => result.kind === "stale");
  if (outdated) return { ...held("stale"), staleReason: outdated.reason };
  const mappings = evidence.filter((result) => result.kind === "mapped");
  const [first] = mappings;
  const ignored = evidence.some((result) => result.kind === "ignored");
  if (!first) return { kind: ignored ? "ignored" : "unmapped" } as const;
  if (ignored) return held("ignored_and_mapped");
  if (
    mappings.some(
      (mapping) =>
        comparisonFields.some((field) => mapping[field] !== first[field]) ||
        detailFields.some(
          (field) =>
            planDetail(mapping.details, field) !==
            planDetail(first.details, field),
        ),
    )
  )
    return held("keys_disagree");
  return first;
}

export function createGroceryMappingService({
  database,
  client,
  admit,
  parsePlan,
  clock,
  singleVariantVerified = () => false,
}: {
  database: Database;
  client: Pick<ReturnType<typeof createGroceryClient>, "barcodeRows">;
  admit: (userId: number) => void;
  parsePlan: (text: string) => Plan;
  clock: { now(): Date };
  singleVariantVerified?: (issuer: string, productId: string) => boolean;
}) {
  function saveMapping(
    userId: number,
    input: Save,
    options?: OperationOptions,
    browser?: { formatChoice?: BarcodeFormat },
  ) {
    admit(userId);
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) throw new OperationError(400, "mapping_invalid");
    const { requestMutationId, ...details } = parsed.data;
    validateFormatChoice(details.key, browser?.formatChoice);
    const internalFormat =
      details.key.kind === "barcode"
        ? options?.trustedBarcodeFormat
        : undefined;
    const internalKey = browser
      ? undefined
      : mappingKey(details.key, internalFormat);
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
      const scan =
        details.key.kind === "barcode" &&
        plan.barcode?.code === details.key.code
          ? plan.barcode.format
          : undefined;
      if (browser?.formatChoice && scan && browser.formatChoice !== scan)
        throw new OperationError(400, "mapping_invalid");
      const format = browser ? (scan ?? browser.formatChoice) : internalFormat;
      const mapping_key = internalKey ?? mappingKey(details.key, format);
      const planned =
        details.key.kind === "barcode" &&
        plan.barcode &&
        (plan.barcode.code === details.key.code ||
          groceryBarcode(plan.barcode.code, plan.barcode.format).identity ===
            groceryBarcode(details.key.code, format).identity)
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

  function* lookupMappingReads(
    userId: number,
    input: Lookup,
    options?: OperationOptions,
    aliases: readonly LineKey[] = [],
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
      return aliases.every(
        (alias) =>
          alias.kind === "store" && normalizePack(alias.packText) === stored,
      ) &&
        scanned === stored &&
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
      ...aliases.flatMap((alias) =>
        alias.kind === "barcode"
          ? groceryBarcode(alias.code, alias.format).forms
          : [],
      ),
      ...(planned
        ? groceryBarcode(planned.code, planned.format ?? undefined).forms
        : []),
    ]);
    let barcodeChanged = false;
    for (const form of forms) {
      const result = yield* grocyRead(["mapping-barcode", form], () =>
        client.barcodeRows(userId, form, options),
      );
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

  function ignoreParams(
    userId: number,
    input: z.input<typeof keySchema>,
    choice?: BarcodeFormat,
  ) {
    admit(userId);
    const parsed = keySchema.safeParse(input);
    if (!parsed.success) throw new OperationError(400, "mapping_invalid");
    validateFormatChoice(parsed.data, choice);
    return { user_id: userId, mapping_key: mappingKey(parsed.data, choice) };
  }

  function ignoreKey(
    userId: number,
    key: z.input<typeof keySchema>,
    choice?: BarcodeFormat,
  ) {
    const params = ignoreParams(userId, key, choice);
    return writeTransaction(database, () => {
      const connection = readConnection(database);
      if (!connection || connection.reset_required)
        throw new OperationError(503, "pantry_reset_required");
      if (connection.user_id !== userId)
        throw new OperationError(409, "grocery_connection_changed");
      insertIgnore(database, {
        ...params,
        generation: connection.generation,
        restore_nonce: currentNonce(database),
        created_at: clock.now().toISOString(),
      });
      return { key_state: "ignored" } as const;
    });
  }

  function unignoreKey(
    userId: number,
    key: z.input<typeof keySchema>,
    choice?: BarcodeFormat,
  ) {
    deleteIgnore(database, ignoreParams(userId, key, choice));
    return { key_state: "active" } as const;
  }

  function connectionSnapshot(userId: number) {
    const connection = readConnection(database);
    return connection?.user_id === userId
      ? {
          generation: connection.generation,
          nonce: currentNonce(database),
          resetRequired: connection.reset_required,
        }
      : undefined;
  }

  function ignoredEvidence(params: Parameters<typeof readIgnoredKey>[1]) {
    const row = readIgnoredKey(database, params);
    if (!row) return { kind: "missing" } as const;
    const current = connectionSnapshot(params.user_id);
    return current?.generation === row.generation &&
      current.nonce === row.restore_nonce &&
      !current.resetRequired
      ? ({ kind: "ignored" } as const)
      : stale("generation_changed");
  }

  function readIgnored(
    userId: number,
    key: z.input<typeof keySchema>,
    choice?: BarcodeFormat,
  ) {
    return ignoredEvidence(ignoreParams(userId, key, choice));
  }

  // Any stored evidence blocks an unmatched write, even if the mapping needs repair.
  function hasLineEvidence(userId: number, keys: readonly LineKey[]) {
    admit(userId);
    return keys.some((key) => {
      const params = {
        user_id: userId,
        mapping_key: mappingKey(key, key.format),
      };
      return (
        !!readIgnoredKey(database, params) || !!mappingLatest(database, params)
      );
    });
  }

  function* decideLineReads(
    userId: number,
    keys: readonly LineKey[],
    options?: OperationOptions,
  ) {
    admit(userId);
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 8)
      throw new OperationError(400, "mapping_invalid");
    const grouped = new Map<string, [LineKey, ...LineKey[]]>();
    for (const lineKey of keys) {
      if (!lineKey || typeof lineKey !== "object")
        throw new OperationError(400, "mapping_invalid");
      const { format, ...raw } = lineKey;
      const checked = lookupSchema.safeParse(raw);
      if (!checked.success) throw new OperationError(400, "mapping_invalid");
      validateFormatChoice(checked.data, format);
      const canonical = mappingKey(checked.data, format);
      const group = grouped.get(canonical);
      if (group) group.push({ ...checked.data, format });
      else grouped.set(canonical, [{ ...checked.data, format }]);
    }

    const before = connectionSnapshot(userId);
    const evidence: Evidence[] = [];
    const reads = [];
    for (const [mapping_key, [{ format, ...key }, ...aliases]] of grouped) {
      const params = { user_id: userId, mapping_key };
      const ignore = ignoredEvidence(params);
      reads.push({
        params,
        ignore: ignore.kind,
        mappingId: mappingLatest(database, params)?.id,
      });
      evidence.push(
        ignore.kind === "missing"
          ? yield* lookupMappingReads(
              userId,
              key,
              { ...options, trustedBarcodeFormat: format },
              aliases,
            )
          : ignore,
      );
    }
    const after = connectionSnapshot(userId);
    if (
      before?.generation !== after?.generation ||
      before?.nonce !== after?.nonce ||
      before?.resetRequired !== after?.resetRequired
    )
      return decideMappingEvidence([stale("generation_changed")]);
    // A later barcode read can outlive changes to an earlier key.
    if (
      reads.some(
        ({ params, ignore, mappingId }) =>
          ignoredEvidence(params).kind !== ignore ||
          mappingLatest(database, params)?.id !== mappingId,
      )
    )
      return decideMappingEvidence([stale("mapping_changed")]);
    return decideMappingEvidence(evidence);
  }

  return {
    saveMapping,
    lookupMapping: (...args: Parameters<typeof lookupMappingReads>) =>
      runGrocy(lookupMappingReads(...args)),
    ignoreKey,
    unignoreKey,
    readIgnored,
    decideLineReads,
    hasLineEvidence,
  };
}
