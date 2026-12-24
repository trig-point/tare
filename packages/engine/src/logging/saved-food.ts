import { sameName } from "@tare/nutrition";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { insertOwnedFood } from "../foods/create.ts";
import { selectOwnFoodCandidates } from "../queries/select-own-food-candidates.ts";
import { type Numbers, nutrientKeys } from "./schemas.ts";

export type OneOffFood = Numbers & {
  name: string;
  provenance: "label" | "estimated";
  source: string | null;
  restaurant: string | null;
};
export type SavedFood = "created" | "reused" | "name_taken";

// A request without a restaurant matches any; one that names a restaurant must match it.
export const sameRestaurant = (
  saved: string | null,
  requested: string | null,
) => requested === null || (saved !== null && sameName(saved, requested));

/** Links a one-off entry to an owned food: reuses a same-name food with the same values, never saves a second food under a taken name. */
export function saveOneOffFood(
  scope: WriteScope,
  userId: number,
  values: OneOffFood,
  explicitServing?: { serving_size: number; serving_unit: string },
): { food_id: number | null; saved_food: SavedFood } {
  const database = scopeDatabase(scope);
  const named = selectOwnFoodCandidates(database, { user_id: userId }).filter(
    (food) => sameName(food.name, values.name),
  );
  // The entry keeps its own snapshot, so any owned food with identical values is safe to link.
  const match = named.find(
    (food) =>
      (!explicitServing ||
        (food.serving_size === explicitServing.serving_size &&
          food.serving_unit === explicitServing.serving_unit)) &&
      food.provenance === values.provenance &&
      sameRestaurant(food.restaurant, values.restaurant) &&
      nutrientKeys.every((key) => food[key] === values[key]),
  );
  if (match) return { food_id: match.id, saved_food: "reused" };
  if (named.length > 0) return { food_id: null, saved_food: "name_taken" };
  const food = insertOwnedFood(scope, userId, {
    ...values,
    serving_size: explicitServing?.serving_size ?? 1,
    serving_unit: explicitServing?.serving_unit ?? "serving",
    source_food_id: null,
  });
  return { food_id: food.id, saved_food: "created" };
}
