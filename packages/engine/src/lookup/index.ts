import {
  fromStoredNutrition,
  type IdentityKey,
  matchesIdentity,
  type NutritionRecord,
  resolveLookup,
  toStoredNutrition,
} from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import { scopeDatabase, writeTransaction } from "../db.ts";
import type { OperationOptions } from "../operations/registry.ts";
import type { SelectSourceFoodResult } from "../queries/select-source-food.ts";
import { selectSourceFoodByKey } from "../queries/select-source-food-by-key.ts";
import { selectSourceFoodsByBarcode } from "../queries/select-source-foods-by-barcode.ts";
import { upsertSourceFood } from "../queries/upsert-source-food.ts";
import { type createOffAdapter, normalizeBarcode } from "../sources/off.ts";
import type {
  createUsdaAdapter,
  UsdaDataType,
  UsdaResult,
} from "../sources/usda.ts";

export interface LookupAdapters {
  usda: ReturnType<typeof createUsdaAdapter>;
  off: ReturnType<typeof createOffAdapter>;
}

type SourceStatus =
  | "ok"
  | "skipped"
  | "unavailable"
  | "rate_limited"
  | "not_called";
type SourceRow = SelectSourceFoodResult;
type LookupFood = Omit<SourceRow, "id"> & { source_food_id: number };
export interface OnlineLookupResult {
  result: "match" | "ambiguous" | "no_match";
  foods: LookupFood[];
  sources: { usda: SourceStatus; off: SourceStatus };
}

export interface OnlineLookupDetails {
  kind: "online";
  rejected: number;
  ambiguous: readonly LookupFood[];
}

function normalizedRecord(record: NutritionRecord): NutritionRecord {
  return {
    ...record,
    barcode: record.barcode === null ? null : normalizeBarcode(record.barcode),
  };
}

function cachedRecord(row: SourceRow): NutritionRecord {
  return normalizedRecord({
    ...fromStoredNutrition(row),
    source: row.source,
    sourceId: row.source_key,
    name: row.name,
    brand: row.brand,
    barcode: row.barcode,
    labelSource: null,
    retrievedAt: row.fetched_at,
    mealKit: null,
  });
}

function publicFood({ id, ...row }: SourceRow): LookupFood {
  return { ...row, source_food_id: id };
}

function storeRecord(database: Database, record: NutritionRecord): SourceRow {
  const stored = toStoredNutrition(record, "source_food");
  if (
    !stored.ok ||
    stored.row.provenance === "estimated" ||
    record.source === "own" ||
    record.retrievedAt === null
  )
    throw new Error("Invalid source nutrition");
  const row = upsertSourceFood(database, {
    ...stored.row,
    provenance: stored.row.provenance,
    source: record.source,
    source_key: record.sourceId,
    name: record.name,
    brand: record.brand,
    barcode: record.barcode,
    fetched_at: record.retrievedAt,
  });
  if (row === null) throw new Error("Source food was not stored");
  return row;
}

async function lookup(
  database: Database,
  adapters: LookupAdapters,
  key: Extract<IdentityKey, { kind: "barcode" | "name" }>,
  options?: OperationOptions,
): Promise<OnlineLookupResult> {
  options?.signal?.throwIfAborted();
  const sources: OnlineLookupResult["sources"] = {
    usda: "not_called",
    off: "not_called",
  };
  let rejected = 0;
  const finish = (
    result: OnlineLookupResult["result"],
    foods: LookupFood[] = [],
  ) => {
    options?.collectLookup?.({
      kind: "online",
      rejected,
      ambiguous: result === "ambiguous" ? foods : [],
    });
    return { result, foods, sources };
  };
  const request = { kind: "explicit", key, basis: "any" } as const;
  const upc =
    key.kind === "barcode" && key.code.length === 13 && key.code.startsWith("0")
      ? key.code.slice(1)
      : null;
  const cached =
    key.kind === "barcode"
      ? selectSourceFoodsByBarcode(database, {
          barcode: key.code,
          upc: upc ?? key.code,
        })
      : [];
  const cachedRecords = cached.map(cachedRecord);
  const cacheResult = resolveLookup(request, { cache: cachedRecords });
  if (cacheResult.status === "match") {
    const selected = new Set(
      cacheResult.records.map(
        (record) => `${record.source}:${record.sourceId}`,
      ),
    );
    return finish(
      "match",
      cached
        .filter((row) => selected.has(`${row.source}:${row.source_key}`))
        .map(publicFood),
    );
  }
  if (cacheResult.final && cacheResult.reason !== "ambiguous")
    return finish("no_match");
  if (cacheResult.final) {
    const candidates = cached.filter(
      (_row, index) => cachedRecords[index]?.basis != null,
    );
    const source = candidates.some((row) => row.source === "usda")
      ? "usda"
      : "off";
    return finish(
      "ambiguous",
      candidates.filter((row) => row.source === source).map(publicFood),
    );
  }

  for (const source of ["usda", "off"] as const) {
    const response =
      source === "usda"
        ? await adapters.usda.search(
            // FDC search matches only the exact stored GTIN token, and it
            // stores a UPC-A with or without the leading zero.
            key.kind === "barcode"
              ? [upc, key.code].filter(Boolean).join(" ")
              : [key.name, key.brand].filter(Boolean).join(" "),
            options,
          )
        : key.kind === "barcode"
          ? await adapters.off.lookupBarcode(key.code, options)
          : await adapters.off.searchName(key.name, key.brand, options);
    options?.signal?.throwIfAborted();
    if (response.status !== "ok") {
      sources[source] =
        response.status === "skipped" || response.status === "unconfigured"
          ? "skipped"
          : response.status === "rate_limited" ||
              (response.status === "error" && response.statusCode === 429)
            ? "rate_limited"
            : "unavailable";
      continue;
    }
    sources[source] = "ok";
    rejected += response.rejected;
    const records = response.records.map(normalizedRecord);
    const resolved = resolveLookup(request, { [source]: records });
    const ambiguous =
      resolved.status === "miss" && resolved.reason === "ambiguous";
    if (resolved.status === "match" || ambiguous) {
      const kept =
        resolved.status === "match"
          ? resolved.records
          : records.filter(
              (record) => matchesIdentity(key, record) && record.basis !== null,
            );
      const rows = writeTransaction(database, (scope) =>
        kept.map((record) => storeRecord(scopeDatabase(scope), record)),
      );
      return finish(ambiguous ? "ambiguous" : "match", rows.map(publicFood));
    }
  }
  return finish("no_match");
}

export function lookupBarcode(
  database: Database,
  adapters: LookupAdapters,
  barcode: string,
  options?: OperationOptions,
) {
  return lookup(
    database,
    adapters,
    {
      kind: "barcode",
      code: normalizeBarcode(barcode),
    },
    options,
  );
}

export function searchOnline(
  database: Database,
  adapters: LookupAdapters,
  name: string,
  brand?: string,
  options?: OperationOptions,
) {
  return lookup(
    database,
    adapters,
    {
      kind: "name",
      name,
      brand: brand ?? null,
    },
    options,
  );
}

export type CandidateFailure =
  | "lookup_unavailable"
  | "lookup_rate_limited"
  | "lookup_failed"
  | "lookup_invalid_response"
  | "food_not_found";
export class CandidateError extends Error {
  readonly code: CandidateFailure | "no_mass_basis" | "unsupported_food";

  constructor(code: CandidateError["code"]) {
    super(code);
    this.code = code;
  }
}
// Generic foods share one group so USDA's relevance order decides between them.
const DATA_TYPE_ORDER: Record<UsdaDataType, number> = {
  Foundation: 0,
  "SR Legacy": 0,
  Branded: 1,
};

function failure(
  result: Exclude<UsdaResult, { status: "ok" }>,
  detail = false,
): CandidateFailure {
  if (result.status === "skipped") return "lookup_unavailable";
  if (result.reason === "invalid_response") return "lookup_invalid_response";
  if (result.statusCode === 429) return "lookup_rate_limited";
  if (detail && result.statusCode === 404) return "food_not_found";
  return "lookup_failed";
}

/** USDA hits with a mass basis for the caller to choose from; writes nothing. */
export async function searchFoodCandidates(
  adapters: LookupAdapters,
  query: string,
  limit: number,
  options?: OperationOptions,
) {
  const result = await adapters.usda.searchCandidates(query, options);
  options?.signal?.throwIfAborted();
  if (result.status !== "ok") throw new CandidateError(failure(result));
  const mass = result.foods.filter(
    ({ record }) => record.basis?.dimension === "mass",
  );
  // Vendor shape drift must not read as a search with no hits.
  if (mass.length === 0 && result.malformed > 0)
    throw new CandidateError("lookup_invalid_response");
  return mass
    .map((food, index) => ({ ...food, index }))
    .sort(
      (left, right) =>
        DATA_TYPE_ORDER[left.dataType] - DATA_TYPE_ORDER[right.dataType] ||
        left.index - right.index,
    )
    .slice(0, limit)
    .map(({ record, dataType }) => ({
      fdc_id: Number(record.sourceId),
      name: record.name,
      data_type: dataType,
      brand: record.brand,
      kcal_per_100g: record.nutrients.kcal?.amount ?? null,
    }));
}

function massRow(row: SourceRow): LookupFood {
  if (cachedRecord(row).basis?.dimension !== "mass")
    throw new CandidateError("no_mass_basis");
  return publicFood(row);
}

/** Stores one chosen USDA food in the shared cache; a cached id is returned as is. */
export async function addSourceFood(
  database: Database,
  adapters: LookupAdapters,
  fdcId: number,
  options?: OperationOptions,
): Promise<LookupFood> {
  if (!adapters.usda.configured) throw new CandidateError("lookup_unavailable");
  const key = { source: "usda", source_key: String(fdcId) } as const;
  const cached = selectSourceFoodByKey(database, key);
  if (cached) return massRow(cached);
  const result = await adapters.usda.fetchCandidate(fdcId, options);
  options?.signal?.throwIfAborted();
  if (result.status !== "ok") throw new CandidateError(failure(result, true));
  const record = result.foods[0]?.record;
  if (!record)
    throw new CandidateError(
      result.noBasis > 0
        ? "no_mass_basis"
        : result.malformed > 0
          ? "lookup_invalid_response"
          : "unsupported_food",
    );
  if (record.basis?.dimension !== "mass")
    throw new CandidateError("no_mass_basis");
  const stored = normalizedRecord(record);
  return writeTransaction(database, (scope) => {
    const scoped = scopeDatabase(scope);
    // An overlapping add may have stored this id while USDA was answering.
    const existing = selectSourceFoodByKey(scoped, key);
    return existing
      ? massRow(existing)
      : publicFood(storeRecord(scoped, stored));
  });
}
