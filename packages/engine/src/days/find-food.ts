import {
  fromStoredNutrition,
  matchesIdentity,
  type NutritionRecord,
  resolveLookup,
} from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import {
  foodChoiceEatingOut,
  foodChoiceFields,
} from "../logging/eating-out.ts";
import type { Reference } from "../logging/intake.ts";
import type { OperationOptions } from "../operations/registry.ts";
import { selectCachedFoodCandidates } from "../queries/select-cached-food-candidates.ts";
import { selectOwnFoodCandidates } from "../queries/select-own-food-candidates.ts";

const provenanceSchema = zod.enum(["verified", "label", "estimated"]);
const nutrientSchema = zod
  .strictObject({ amount: zod.number(), provenance: provenanceSchema })
  .nullable();
export const findFoodInput = zod.strictObject({
  name: zod.string().trim().min(1),
  brand: zod.string().trim().min(1).optional(),
});
export const findFoodOutput = zod.strictObject({
  result: zod.enum(["match", "no_match", "ambiguous"]),
  foods: zod.array(
    zod.strictObject({
      reference: zod.strictObject({
        kind: zod.enum(["food", "source_food"]),
        id: zod.number().int().positive(),
      }),
      ...foodChoiceFields,
      name: zod.string(),
      brand: zod.string().nullable(),
      serving: zod.strictObject({
        dimension: zod.enum(["mass", "volume", "count"]),
        amount: zod.number().positive(),
        unit: zod.string(),
      }),
      nutrients: zod.strictObject({
        kcal: nutrientSchema,
        protein_g: nutrientSchema,
        carbs_g: nutrientSchema,
        fat_g: nutrientSchema,
        fiber_g: nutrientSchema,
      }),
      provenance: provenanceSchema,
    }),
  ),
});

type FoodChoice = zod.output<typeof findFoodOutput>["foods"][number];

export interface FindFoodLookupDetails {
  kind: "local";
  rejected: 0;
  ambiguous: readonly FoodChoice[];
}

export function findFood(
  database: Database,
  personId: number,
  input: zod.infer<typeof findFoodInput>,
  options?: OperationOptions,
) {
  options?.signal?.throwIfAborted();
  const references = new Map<
    NutritionRecord,
    { reference: Reference; provenance: zod.infer<typeof provenanceSchema> }
  >();
  const own = selectOwnFoodCandidates(database, { user_id: personId }).map(
    (row): NutritionRecord => {
      const provenance = provenanceSchema.parse(row.provenance);
      const record: NutritionRecord = {
        ...fromStoredNutrition({ ...row, provenance }),
        source: "own",
        sourceId: String(row.id),
        name: row.name,
        brand: null,
        barcode: null,
        labelSource: row.source,
        retrievedAt: null,
        mealKit:
          row.service !== null && row.meal_name !== null
            ? { service: row.service, mealName: row.meal_name, chef: row.chef }
            : null,
      };
      references.set(record, {
        reference: { kind: "food", id: row.id },
        provenance,
      });
      return record;
    },
  );
  const cache = selectCachedFoodCandidates(database).map(
    (row): NutritionRecord => {
      const record: NutritionRecord = {
        ...fromStoredNutrition(row),
        source: row.source,
        sourceId: row.source_key,
        name: row.name,
        brand: row.brand,
        barcode: null,
        labelSource: null,
        retrievedAt: row.fetched_at,
        mealKit: null,
      };
      references.set(record, {
        reference: { kind: "source_food", id: row.id },
        provenance: row.provenance,
      });
      return record;
    },
  );
  const key = {
    kind: "name",
    name: input.name,
    brand: input.brand ?? null,
  } as const;
  const resolved = resolveLookup(
    {
      kind: "automatic",
      key,
      basis: "any",
    },
    { own, cache },
  );
  function choice(record: NutritionRecord): FoodChoice {
    if (!record.basis)
      throw new Error("Lookup returned a food without a basis");
    const stored = references.get(record);
    if (!stored) throw new Error("Lookup returned an unknown food reference");
    return {
      ...stored,
      ...foodChoiceEatingOut(
        database,
        personId,
        stored.reference.kind === "food" ? stored.reference.id : null,
        stored.reference.kind === "source_food" ? stored.reference.id : null,
      ),
      name: record.name,
      brand: record.brand,
      serving: record.basis,
      nutrients: record.nutrients,
    };
  }
  if (options?.collectLookup) {
    const tier =
      resolved.status === "miss" && resolved.reason === "ambiguous"
        ? resolved.identityMatched.at(-1)
        : undefined;
    const candidates = tier === "own" ? own : tier === "cache" ? cache : [];
    options.collectLookup({
      kind: "local",
      rejected: 0,
      ambiguous: candidates.flatMap((record) =>
        record.basis && matchesIdentity(key, record) ? [choice(record)] : [],
      ),
    });
  }
  if (resolved.status === "miss")
    return {
      result: resolved.reason === "ambiguous" ? "ambiguous" : "no_match",
      foods: [],
    };
  return { result: "match", foods: resolved.records.map(choice) };
}
