import {
  fromStoredNutrition,
  type ServingBasis,
  servingsFor,
} from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { attachFoodBarcode } from "../foods/barcodes.ts";
import { OperationError } from "../operations/registry.ts";
import {
  type PantryStock,
  prepBatchPrefix,
  type StockOutcome,
} from "../pantry/requests.ts";
import { selectedTemplate } from "../plan/reader.ts";
import { assignSlot, minuteOfDay } from "../plan/slots.ts";
import { insertIntakeEntry } from "../queries/insert-intake-entry.ts";
import { insertIntakeToppingChange } from "../queries/insert-intake-topping-change.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectIntakeByClient } from "../queries/select-intake-by-client.ts";
import { selectSourceFood } from "../queries/select-source-food.ts";
import { canonicalInstant, localDay } from "./day.ts";
import {
  adHocBasis,
  eatingOutValue,
  referenceEatingOut,
} from "./eating-out.ts";
import { type Claim, resolveProvenance } from "./provenance.ts";
import { saveOneOffFood } from "./saved-food.ts";
import {
  type Numbers,
  numbersFrom,
  nutrientKeys,
  type ToppingChange,
  validateNumbers,
} from "./schemas.ts";
import { changeToppings } from "./topping-changes.ts";

export interface Clock {
  now(): Date;
}
export type Reference = { kind: "food" | "source_food"; id: number };
type ServingRange = { low: number; high: number };
const mealPartPrefix = "meal-part:";
export const mealPartClientId = (key: string, part: number) =>
  `${mealPartPrefix}${key}:${part}`;
const measuredAmount = {
  amount_estimated: 0,
  servings_low: null,
  servings_high: null,
} as const;

export function readServingRange(
  servings: number,
  low?: number,
  high?: number,
): ServingRange | null {
  if (low === undefined && high === undefined) return null;
  if (
    low === undefined ||
    high === undefined ||
    !Number.isFinite(low) ||
    !Number.isFinite(high) ||
    low <= 0 ||
    low > servings ||
    servings > high
  )
    throw new OperationError(400, "invalid_bounds");
  return { low, high };
}

export type IntakeInput = {
  client_id: string;
  eaten_at?: string;
  portion_note?: string | null;
  slot?: { template_id: number; position: number };
  eating_out?: boolean;
  kcal_basis?: "menu" | "other";
  packaged_food?: boolean;
  historicalImport?: true;
  orderMeal?: boolean;
  photoPart?: true;
} & (
  | {
      reference: Reference;
      servings: number;
      claim: Pick<Claim, "provenance">;
      estimatedRange?: ServingRange | null;
      topping_changes?: ToppingChange[];
    }
  | {
      name: string;
      numbers: Numbers;
      claim: Claim;
      saveFood?:
        | true
        | {
            numbers: Numbers;
            servings: number;
            serving_size: number;
            serving_unit: string;
            barcode?: string;
          };
      restaurant?: string;
    }
);
export function referenceSnapshot(
  scope: WriteScope,
  person: Person,
  reference: Reference,
  servings: number,
  claim: Claim = {},
  estimatedRange?: ServingRange | null,
  orderMeal = false,
  resolvedFood?: ReferenceFood,
) {
  const food = resolvedFood ?? readReferenceFood(scope, person, reference);
  if (!food) throw new OperationError(404, "food_not_found");
  return {
    ...snapshotFromFood(food, servings, claim, estimatedRange),
    ...referenceEatingOut(scopeDatabase(scope), food, orderMeal),
  };
}

export function readReferenceFood(
  scope: WriteScope,
  person: Person,
  reference: Reference,
) {
  return findReferenceFood(scopeDatabase(scope), person, reference);
}

export function findReferenceFood(
  database: Database,
  person: Person,
  reference: Reference,
) {
  return reference.kind === "food"
    ? selectFood(database, { user_id: person.id, id: reference.id })
    : selectSourceFood(database, { id: reference.id });
}

type ReferenceFood = NonNullable<ReturnType<typeof readReferenceFood>>;

type FoodPartError =
  | "food_not_found"
  | "no_serving_basis"
  | "dimension_mismatch"
  | "amount_out_of_range"
  | "ingredient_kcal_unknown"
  | "ingredient_protein_unknown"
  | "invalid_part";

export function foodPartError(code: FoodPartError, part: number) {
  return new OperationError(
    code === "food_not_found" ? 404 : 400,
    code,
    {},
    undefined,
    part,
  );
}

export function gramsToServings(
  grams: number,
  basis: ServingBasis,
  part: number,
) {
  const converted = servingsFor(grams, "g", basis);
  if (converted.ok) return converted.value;
  throw foodPartError(
    converted.reason === "dimension_mismatch"
      ? converted.reason
      : "amount_out_of_range",
    part,
  );
}

type WeighedFood = { grams: number } & (
  | { food_id: number }
  | { source_food_id: number }
);

type FoodReference = { food_id: number } | { source_food_id: number };

/** An owned or source food with its serving basis; refuses a food with no usable basis. */
export function readBasisFood(
  database: Database,
  person: Person,
  input: FoodReference,
  part: number,
) {
  const reference: Reference =
    "food_id" in input
      ? { kind: "food", id: input.food_id }
      : { kind: "source_food", id: input.source_food_id };
  const food = findReferenceFood(database, person, reference);
  if (!food) throw foodPartError("food_not_found", part);
  if ((food.serving_size === null) !== (food.serving_unit === null))
    throw foodPartError("no_serving_basis", part);
  const provenance = resolveProvenance({}, food);
  const { basis } = fromStoredNutrition({ ...food, provenance });
  if (!basis?.unit.trim()) throw foodPartError("no_serving_basis", part);
  return { reference, food, provenance, basis };
}

export function readWeighedFood(
  scope: WriteScope,
  person: Person,
  input: WeighedFood,
  part: number,
) {
  const read = readBasisFood(scopeDatabase(scope), person, input, part);
  return {
    ...read,
    servings: gramsToServings(input.grams, read.basis, part),
  };
}

function snapshotFromFood(
  food: ReferenceFood,
  servings: number,
  claim: Claim,
  estimatedRange?: ServingRange | null,
) {
  const perServing = numbersFrom(food);
  const numbers = { ...perServing };
  for (const key of nutrientKeys) {
    const value = numbers[key];
    numbers[key] = value === null ? null : value * servings;
  }
  if (estimatedRange !== undefined) {
    numbers.kcal_low =
      estimatedRange && food.kcal !== null
        ? (perServing.kcal_low ?? food.kcal) * estimatedRange.low
        : null;
    numbers.kcal_high =
      estimatedRange && food.kcal !== null
        ? (perServing.kcal_high ?? food.kcal) * estimatedRange.high
        : null;
  }
  if (
    nutrientKeys.some(
      (key) => numbers[key] !== null && !Number.isFinite(numbers[key]),
    )
  )
    throw new OperationError(400, "invalid_request");
  return {
    ...numbers,
    name: food.name,
    source: food.source,
    provenance:
      estimatedRange === undefined
        ? resolveProvenance(claim, food)
        : "estimated",
    ...(estimatedRange === undefined
      ? measuredAmount
      : {
          amount_estimated: 1 as const,
          servings_low: estimatedRange?.low ?? null,
          servings_high: estimatedRange?.high ?? null,
        }),
  };
}

type Inserted = ReturnType<typeof writeIntake>;
/** `suppress` writes nutrition only; a pantry stock records the outcome in the same scope. */
export function insertIntake(
  scope: WriteScope,
  person: Person,
  input: IntakeInput,
  clock: Clock,
  stock: "suppress",
  mealPartFood?: ReferenceFood,
): Inserted;
export function insertIntake(
  scope: WriteScope,
  person: Person,
  input: IntakeInput,
  clock: Clock,
  stock: PantryStock,
): Inserted & { stock: StockOutcome | null };
export function insertIntake(
  scope: WriteScope,
  person: Person,
  input: IntakeInput,
  clock: Clock,
  stock: "suppress" | PantryStock,
  mealPartFood?: ReferenceFood,
) {
  const result = writeIntake(scope, person, input, clock, mealPartFood);
  if (stock === "suppress") return result;
  return {
    ...result,
    stock:
      result.entry.amount_estimated === 1
        ? null
        : stock.record(scope, person.id, result.entry, result.created),
  };
}

function writeIntake(
  scope: WriteScope,
  person: Person,
  input: IntakeInput,
  clock: Clock,
  mealPartFood?: ReferenceFood,
) {
  const database = scopeDatabase(scope);
  let adHoc:
    | {
        provenance: ReturnType<typeof resolveProvenance>;
        kcal_basis: ReturnType<typeof adHocBasis>;
        defaultTag: boolean;
      }
    | undefined;
  if ("reference" in input) {
    if (input.kcal_basis !== undefined || input.packaged_food !== undefined)
      throw new OperationError(400, "invalid_kcal_basis");
  } else {
    const provenance = resolveProvenance(input.claim, null);
    const restaurant = input.restaurant !== undefined;
    if (restaurant && input.packaged_food)
      throw new OperationError(400, "invalid_request");
    const basis = adHocBasis(
      input.kcal_basis,
      input.numbers.kcal,
      provenance === "label" && !restaurant,
      input.packaged_food === true,
    );
    // Classify as referenceEatingOut will classify the saved restaurant food.
    const menu = restaurant && provenance === "label";
    if (menu && input.kcal_basis === "other")
      throw new OperationError(400, "invalid_kcal_basis");
    adHoc = {
      provenance,
      kcal_basis: menu ? "menu" : basis,
      defaultTag: restaurant,
    };
  }
  const replay = selectIntakeByClient(database, {
    user_id: person.id,
    client_id: input.client_id,
  });
  if (replay) return { entry: replay, created: false };
  // Batch requests own this prefix, so no intake can hold a batch input's key.
  if (input.client_id.startsWith(prepBatchPrefix))
    throw new OperationError(400, "invalid_request");
  if (
    input.client_id.startsWith(mealPartPrefix) &&
    !mealPartFood &&
    !input.photoPart
  )
    throw new OperationError(400, "invalid_request");
  const saveFood = !("reference" in input) && input.saveFood ? input : null;
  const instant = clock.now();
  const now = instant.toISOString();
  const eaten_at = canonicalInstant(input.eaten_at ?? now);
  let snapshot: ReturnType<typeof referenceSnapshot>;
  let toppings: ReturnType<typeof changeToppings> | undefined;
  if ("reference" in input) {
    let linked: ReferenceFood | undefined;
    if (input.topping_changes?.length) {
      linked = readReferenceFood(scope, person, input.reference) ?? undefined;
      if (!linked || !("user_id" in linked))
        throw new OperationError(404, "food_not_found");
      toppings = changeToppings(
        database,
        person.id,
        linked,
        input.topping_changes,
      );
    }
    snapshot = referenceSnapshot(
      scope,
      person,
      input.reference,
      input.servings,
      input.claim,
      input.estimatedRange,
      input.orderMeal,
      toppings?.food ?? mealPartFood,
    );
    // The changed numbers replace the food's, but it keeps the food's menu basis.
    if (linked)
      snapshot = {
        ...snapshot,
        ...referenceEatingOut(database, linked, input.orderMeal),
      };
  } else {
    if (!adHoc) throw new Error("Ad hoc nutrition was not classified");
    validateNumbers(input.numbers);
    snapshot = {
      ...measuredAmount,
      ...input.numbers,
      name: input.name.trim(),
      ...adHoc,
      source: input.claim.source ?? null,
    };
    if (!snapshot.name) throw new OperationError(400, "invalid_request");
  }
  const { defaultTag, ...storedSnapshot } = snapshot;
  const eating_out = eatingOutValue(
    input.eating_out,
    defaultTag && !mealPartFood,
    !input.packaged_food && snapshot.kcal_basis !== "label",
  );
  let saved: ReturnType<typeof saveOneOffFood> | undefined;
  const explicitServing =
    saveFood?.saveFood === true ? undefined : saveFood?.saveFood;
  if (saveFood) {
    const { provenance } = snapshot;
    if (provenance === "verified")
      throw new Error("A one-off entry cannot be verified");
    saved = saveOneOffFood(
      scope,
      person.id,
      {
        ...(explicitServing?.numbers ?? numbersFrom(snapshot)),
        name: snapshot.name,
        // Package numbers are a label, so later logs of the food stay untaggable.
        provenance: input.packaged_food ? "label" : provenance,
        source:
          snapshot.source ?? (input.packaged_food ? "Package label" : null),
        restaurant: saveFood.restaurant ?? null,
      },
      explicitServing,
    );
    if (explicitServing?.barcode !== undefined) {
      if (saved.food_id === null)
        throw new OperationError(409, "food_name_taken");
      attachFoodBarcode(
        scope,
        person.id,
        saved.food_id,
        explicitServing.barcode,
        now,
      );
    }
  }
  const linkedFood = saved?.food_id ?? null;
  const day = localDay(eaten_at, person.timezone, person.day_start_hour);
  const plan = selectedTemplate(database, person, day, instant);
  const slot =
    input.slot === undefined
      ? assignSlot(plan.slots, minuteOfDay(eaten_at, person))
      : plan.slots.find(
          (slot) =>
            slot.template_id === input.slot?.template_id &&
            slot.position === input.slot.position,
        );
  if (input.slot !== undefined && !slot)
    throw new OperationError(400, "slot_not_found");
  const inserted = insertIntakeEntry(database, {
    ...storedSnapshot,
    eating_out,
    kcal_basis: input.historicalImport ? "legacy" : snapshot.kcal_basis,
    packaged_food: input.packaged_food ? 1 : 0,
    user_id: person.id,
    client_id: input.client_id,
    food_id:
      "reference" in input && input.reference.kind === "food"
        ? input.reference.id
        : linkedFood,
    source_food_id:
      "reference" in input && input.reference.kind === "source_food"
        ? input.reference.id
        : null,
    servings:
      "reference" in input
        ? input.servings
        : linkedFood === null
          ? null
          : (explicitServing?.servings ?? null),
    eaten_at,
    day,
    slot_template_id: slot?.template_id ?? null,
    slot_position: slot?.position ?? null,
    portion_note: toppings
      ? [input.portion_note, toppings.note].filter(Boolean).join("; ")
      : (input.portion_note ?? null),
    created_at: now,
    updated_at: now,
  });
  const entry =
    inserted ??
    selectIntakeByClient(database, {
      user_id: person.id,
      client_id: input.client_id,
    });
  if (!entry) throw new Error("Intake insert returned no entry");
  if (inserted && toppings)
    insertIntakeToppingChange(database, {
      ...toppings.stored,
      user_id: person.id,
      intake_id: inserted.id,
    });
  return {
    entry,
    created: inserted !== null,
    ...(saved && { saved_food: saved.saved_food }),
  };
}
