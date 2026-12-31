import { createHash, randomUUID } from "node:crypto";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import {
  kcalRangeSchema,
  ledgerTotals,
  ledgerTotalsSchema,
} from "../days/ledger.ts";
import { scopeDatabase, type WriteScope, writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { readableLabel } from "../photo/estimate-schema.ts";
import { insertMealReceipt } from "../queries/insert-meal-receipt.ts";
import {
  type SelectIntakeByClientResult,
  selectIntakeByClient,
} from "../queries/select-intake-by-client.ts";
import { selectMealReceipt } from "../queries/select-meal-receipt.ts";
import { intakeRead } from "./eating-out.ts";
import {
  type Clock,
  foodPartError,
  gramsToServings,
  insertIntake,
  mealPartClientId,
  readReferenceFood,
  readWeighedFood,
} from "./intake.ts";
import { intakeReadRow, numbersFrom, nutrientKeys } from "./schemas.ts";
import {
  type DishPart,
  dishFood,
  dishPart,
  placeName,
  shareNote,
} from "./shared-dish.ts";

const foodId = zod.number().int().positive();
const grams = zod.number().positive();
const amounts = {
  grams,
  grams_low: grams.optional(),
  grams_high: grams.optional(),
};
const weighedPart = zod
  .union([
    zod.strictObject({ food_id: foodId, ...amounts }),
    zod.strictObject({ source_food_id: foodId, ...amounts }),
  ])
  .refine(
    ({ grams, grams_low, grams_high }) =>
      (grams_low === undefined && grams_high === undefined) ||
      (grams_low !== undefined &&
        grams_high !== undefined &&
        grams_low <= grams &&
        grams <= grams_high),
  );

const labelPart = zod.strictObject({
  name: zod.string().trim().min(1).max(120),
  label: readableLabel,
  servings: zod.number().positive(),
});
const mealPart = zod.union([weighedPart, labelPart, dishPart]);

const mealInput = zod.strictObject({
  client_id: zod.string().min(1).max(100),
  eaten_at: zod.string().optional(),
  meal_note: zod.string().max(200).optional(),
  parts: zod.array(mealPart).min(1).max(12),
  restaurant: placeName.optional(),
});
export const restaurantMealInput = mealInput.refine(
  ({ parts, restaurant }) =>
    parts.some((part) => "dish" in part) === (restaurant !== undefined),
);
const mealOutput = zod.strictObject({
  entries: zod.array(intakeReadRow),
  saved_food: zod.literal("name_taken").optional(),
  /** Parts that kept a published food's numbers instead of the range sent. */
  range_not_used: zod.array(zod.number().int().positive()).optional(),
  totals: ledgerTotalsSchema,
  kcal_range: kcalRangeSchema,
});

function writeDish(
  scope: WriteScope,
  person: Person,
  clock: Clock,
  input: zod.infer<typeof mealInput>,
  part: DishPart,
  partNumber: number,
  client_id: string,
) {
  const { restaurant } = input;
  if (restaurant === undefined) throw new Error("A dish needs a restaurant");
  const reference = {
    kind: "food" as const,
    id: dishFood(scope, person, restaurant, part, partNumber),
  };
  const food = readReferenceFood(scope, person, reference);
  if (!food) throw new Error("Saved dish not found");
  const { ate_low, ate_high, of } = part;
  const result = insertIntake(
    scope,
    person,
    {
      reference,
      servings: part.ate / of,
      ...(ate_low !== undefined &&
        ate_high !== undefined && {
          estimatedRange: { low: ate_low / of, high: ate_high / of },
        }),
      claim: {},
      client_id,
      eaten_at: input.eaten_at,
      eating_out: true,
      portion_note: [shareNote(part), input.meal_note]
        .filter(Boolean)
        .join(". "),
    },
    clock,
    "suppress",
    food,
  );
  if (!result.created) throw new OperationError(409, "mutation_conflict");
  return result.entry;
}

function writePart(
  scope: WriteScope,
  person: Person,
  clock: Clock,
  input: zod.infer<typeof mealInput>,
  part: zod.infer<typeof mealPart>,
  partNumber: number,
  partKey: string,
) {
  const client_id = mealPartClientId(partKey, partNumber);
  if ("dish" in part)
    return writeDish(scope, person, clock, input, part, partNumber, client_id);
  if ("label" in part) {
    const { serving_size, serving_unit } = part.label;
    const perServing = numbersFrom(part.label);
    const numbers = { ...perServing };
    for (const key of nutrientKeys) {
      const value = perServing[key];
      numbers[key] = value === null ? null : value * part.servings;
    }
    return insertIntake(
      scope,
      person,
      {
        client_id,
        eaten_at: input.eaten_at,
        portion_note: [
          `${part.servings} × ${serving_size} ${serving_unit}`,
          input.meal_note,
        ]
          .filter(Boolean)
          .join(". "),
        name: part.name,
        numbers,
        claim: { provenance: "label", source: "Package label" },
        packaged_food: true,
        photoPart: true,
        saveFood: {
          numbers: perServing,
          serving_size,
          serving_unit,
          servings: part.servings,
        },
      },
      clock,
      "suppress",
    ).entry;
  }
  const { reference, food, basis, servings } = readWeighedFood(
    scope,
    person,
    part,
    partNumber,
  );
  const { grams, grams_low, grams_high } = part;
  const estimatedRange =
    grams_low === undefined || grams_high === undefined
      ? null
      : {
          low: gramsToServings(grams_low, basis, partNumber),
          high: gramsToServings(grams_high, basis, partNumber),
        };
  const estimate =
    estimatedRange === null
      ? `Estimated ${grams} g`
      : `Estimated ${grams} g (${grams_low} to ${grams_high} g)`;
  try {
    const result = insertIntake(
      scope,
      person,
      {
        reference,
        servings,
        estimatedRange,
        claim: {},
        client_id,
        eaten_at: input.eaten_at,
        portion_note: input.meal_note
          ? `${estimate}. ${input.meal_note}`
          : estimate,
      },
      clock,
      "suppress",
      food,
    );
    if (!result.created) throw new OperationError(409, "mutation_conflict");
    return result.entry;
  } catch (error) {
    if (error instanceof OperationError && error.code === "invalid_request")
      throw foodPartError("amount_out_of_range", partNumber);
    throw error;
  }
}

function finiteAmount(amount: number, part: number) {
  if (!Number.isFinite(amount))
    throw foodPartError("amount_out_of_range", part);
}

// Read from what each entry stored, so editing a food never changes a replay.
function unusedRanges(
  input: zod.infer<typeof mealInput>,
  entries: SelectIntakeByClientResult[],
) {
  return input.parts.flatMap((part, index) => {
    const entry = entries[index];
    if (!entry || !("dish" in part)) return [];
    const { kcal_low, kcal_high, source, ate, of } = part;
    if (kcal_low === undefined || kcal_high === undefined) return [];
    // The same arithmetic the entry was written with, so equality is exact.
    const used =
      entry.provenance === "estimated" &&
      entry.source === source &&
      entry.kcal_low === kcal_low * ((part.ate_low ?? ate) / of) &&
      entry.kcal_high === kcal_high * ((part.ate_high ?? ate) / of);
    return used ? [] : [index + 1];
  });
}

function mealSummary(
  database: Parameters<typeof intakeRead>[0],
  input: zod.infer<typeof mealInput>,
  entries: SelectIntakeByClientResult[],
) {
  const shared = input.parts.some((part) => "dish" in part);
  const bounds = entries.map((entry, index) => {
    for (const key of nutrientKeys) {
      const value = entry[key];
      if (value !== null) finiteAmount(value, index + 1);
    }
    // In a shared meal a published number is its own range.
    if (shared && entry.provenance !== "estimated" && entry.kcal !== null)
      return { low: entry.kcal, high: entry.kcal };
    return entry.kcal_low === null || entry.kcal_high === null
      ? null
      : { low: entry.kcal_low, high: entry.kcal_high };
  });
  const totals = ledgerTotals(entries, finiteAmount);
  let kcal_range = null;
  if (bounds.every((range) => range !== null)) {
    kcal_range = { low: 0, high: 0 };
    for (const [index, range] of bounds.entries()) {
      kcal_range.low += range.low;
      kcal_range.high += range.high;
      finiteAmount(kcal_range.low, index + 1);
      finiteAmount(kcal_range.high, index + 1);
    }
  }
  const range_not_used = unusedRanges(input, entries);
  return {
    ...(range_not_used.length > 0 && { range_not_used }),
    entries: entries.map((entry) => intakeRead(database, entry)),
    ...(entries.some(
      (entry) => entry.packaged_food === 1 && entry.food_id === null,
    )
      ? { saved_food: "name_taken" as const }
      : {}),
    totals,
    kcal_range,
  };
}

export const logMealParts = defineOperation({
  name: "log_meal_parts",
  description:
    "Get food IDs first with search_food_candidates and add_source_food, or with find_food. Send client_id and 1 to 12 parts. Each part needs grams and one food_id or source_food_id. For a range, send both grams_low and grams_high. Photo label parts use name, label and servings. For a shared or unlabeled restaurant meal, send restaurant and one part per dish: dish, ate and of (your share, such as 1 of 2), with optional unit pieces or g, and ate_low with ate_high for an uncertain share. With g, of is the weight of the whole dish. kcal_low, kcal_high and source describe the whole dish and need the person's confirmation; send all three with optional kcal and macros, or none to reuse the saved range. range_not_used lists the parts that kept published numbers.",
  method: "POST",
  path: "/api/intake/meal-parts",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 8192,
  input: restaurantMealInput,
  // Let the operation report the part position even when other fields are invalid.
  mcpInput: zod.looseObject({
    client_id: zod.unknown().optional(),
    eaten_at: zod.unknown().optional(),
    meal_note: zod.unknown().optional(),
    restaurant: zod.unknown().optional(),
    parts: zod.union([zod.array(zod.unknown()), zod.unknown()]).optional(),
  }),
  inputRejection(error) {
    const issue = error.issues.find(
      ({ path }) => path[0] === "parts" && typeof path[1] === "number",
    );
    const index = issue?.path[1];
    return typeof index === "number"
      ? foodPartError("invalid_part", index + 1)
      : undefined;
  },
  output: mealOutput,
  handler(input, context) {
    return writeTransaction(context.database, (scope) =>
      writeMealParts(scope, operationPerson(context), input, context.clock),
    );
  },
});

export function writeMealParts(
  scope: WriteScope,
  person: Person,
  input: zod.infer<typeof restaurantMealInput>,
  clock: Clock,
): { status: 200 | 201; body: ReturnType<typeof mealSummary> } {
  const request_hash = createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex");
  const database = scopeDatabase(scope);
  const key = { user_id: person.id, client_id: input.client_id };
  const receipt = selectMealReceipt(database, key);
  if (receipt) {
    if (receipt.request_hash !== request_hash)
      throw new OperationError(409, "mutation_conflict");
    const entries = Array.from(
      { length: receipt.part_count },
      (_part, index) => {
        const entry = selectIntakeByClient(database, {
          user_id: person.id,
          client_id: mealPartClientId(receipt.part_key, index + 1),
        });
        if (!entry) throw new OperationError(409, "meal_part_deleted");
        return entry;
      },
    );
    return {
      status: 200,
      body: mealSummary(database, input, entries),
    };
  }

  const now = clock.now();
  const part_key = randomUUID();
  const receiptInsert = insertMealReceipt(database, {
    ...key,
    part_key,
    request_hash,
    part_count: input.parts.length,
    created_at: now.toISOString(),
  });
  if (receiptInsert.changes !== 1)
    throw new Error("Meal receipt was not inserted");
  const writeClock = { now: () => now };
  const entries = input.parts.map((part, index) =>
    writePart(scope, person, writeClock, input, part, index + 1, part_key),
  );
  return {
    status: 201,
    body: mealSummary(database, input, entries),
  };
}
