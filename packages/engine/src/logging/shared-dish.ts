import { sameName } from "@tare/nutrition";
import { z as zod } from "zod";
import { dishCaps } from "../agent/food-contract.ts";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { editOwnedFood, insertOwnedFood } from "../foods/create.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { selectOwnFoodCandidates } from "../queries/select-own-food-candidates.ts";
import { selectRegularMealFood } from "../queries/select-regular-meal-food.ts";
import { sameRestaurant } from "./saved-food.ts";

const kcal = zod.number().nonnegative();
const macro = kcal.optional();
const amount = zod.number().positive();

// Short enough that 12 dishes fit the request body limit. No defaults: they would change request hashes.
export const placeName = zod.string().trim().min(1).max(dishCaps.text);
export const dishPart = zod
  .strictObject({
    dish: zod.string().trim().min(1).max(dishCaps.text),
    kcal_low: kcal.optional(),
    kcal_high: kcal.optional(),
    source: zod.string().trim().min(1).max(200).optional(),
    kcal: macro,
    protein_g: macro,
    carbs_g: macro,
    fat_g: macro,
    fiber_g: macro,
    ate: amount,
    of: amount,
    unit: zod.enum(["pieces", "g"]).optional(),
    ate_low: amount.optional(),
    ate_high: amount.optional(),
  })
  .refine((part) => {
    const { kcal_low: low, kcal_high: high, source } = part;
    // Numbers without a range would be dropped, so they are refused.
    if (low === undefined || high === undefined || source === undefined)
      return [
        low,
        high,
        source,
        part.kcal,
        part.protein_g,
        part.carbs_g,
        part.fat_g,
        part.fiber_g,
      ].every((value) => value === undefined);
    return (
      low <= high &&
      (part.kcal === undefined || (low <= part.kcal && part.kcal <= high))
    );
  })
  .refine(({ ate, of, ate_low, ate_high }) => {
    if (ate > of) return false;
    if (ate_low === undefined || ate_high === undefined)
      return ate_low === ate_high;
    return ate_low <= ate && ate <= ate_high && ate_high <= of;
  });
export type DishPart = zod.infer<typeof dishPart>;

export function shareNote({ ate, of, unit, ate_low, ate_high }: DishPart) {
  const share = [`${ate} of ${of}`, unit].filter(Boolean).join(" ");
  return ate_low === undefined ? share : `${share} (${ate_low} to ${ate_high})`;
}

/** The person's saved food for this dish at this restaurant, published numbers first, then newest. */
export function savedDish(
  database: OperationDependencies["database"],
  userId: number,
  name: string,
  restaurant: string,
  rangeSent: boolean,
) {
  const matches = selectOwnFoodCandidates(database, { user_id: userId })
    .filter(
      (food) =>
        sameName(food.name, name) &&
        sameRestaurant(food.restaurant, restaurant) &&
        food.serving_size === 1 &&
        (food.serving_unit === "dish" ||
          (food.provenance !== "estimated" && food.serving_unit === "order")) &&
        food.source_food_id === null &&
        // With no range sent, the saved food has to give one.
        (rangeSent ||
          (food.provenance === "estimated"
            ? food.kcal_low !== null && food.kcal_high !== null
            : food.kcal !== null)) &&
        !selectRegularMealFood(database, { user_id: userId, id: food.id }),
    )
    .reverse();
  return (
    matches.find((food) => food.provenance !== "estimated") ?? matches.at(0)
  );
}

/** The id of the food one dish part logs, saving or updating the person's record when a range is sent. */
export function dishFood(
  scope: WriteScope,
  person: Person,
  restaurant: string,
  part: DishPart,
  partNumber: number,
) {
  const { kcal_low, kcal_high, source } = part;
  const rangeSent = kcal_low !== undefined && kcal_high !== undefined;
  const saved = savedDish(
    scopeDatabase(scope),
    person.id,
    part.dish,
    restaurant,
    rangeSent,
  );
  if (kcal_low === undefined || kcal_high === undefined) {
    if (saved) return saved.id;
    throw new OperationError(
      400,
      "dish_range_needed",
      {},
      [
        `No saved range for "${part.dish}" at this restaurant. Send kcal_low, kcal_high and source.`,
      ],
      partNumber,
    );
  }
  if (saved && saved.provenance !== "estimated") return saved.id;
  const numbers = {
    kcal: part.kcal ?? (kcal_low + kcal_high) / 2,
    kcal_low,
    kcal_high,
    protein_g: part.protein_g ?? null,
    carbs_g: part.carbs_g ?? null,
    fat_g: part.fat_g ?? null,
    fiber_g: part.fiber_g ?? null,
  };
  const estimate = { ...numbers, source: source ?? null };
  if (saved) {
    editOwnedFood(scope, { user_id: person.id, id: saved.id }, estimate);
    return saved.id;
  }
  return insertOwnedFood(scope, person.id, {
    ...estimate,
    name: part.dish,
    serving_size: 1,
    serving_unit: "dish",
    provenance: "estimated",
    source_food_id: null,
    restaurant,
  }).id;
}
