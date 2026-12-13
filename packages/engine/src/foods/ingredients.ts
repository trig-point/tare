import type { Provenance } from "@tare/nutrition";
import { foodPartError } from "../logging/intake.ts";

export const ingredientNutrients = [
  "kcal",
  "protein_g",
  "carbs_g",
  "fat_g",
  "fiber_g",
] as const;
export type IngredientNutrient = (typeof ingredientNutrients)[number];
export type IngredientTotal = {
  amount: number;
  part: number;
  complete: boolean;
};
export type IngredientTotals = Record<IngredientNutrient, IngredientTotal>;

/** One ingredient read from its food: the label values and how many servings are used. */
export type WeighedIngredient = {
  food: Record<IngredientNutrient, number | null>;
  provenance: Provenance;
  servings: number;
};

export function checkedBatchAmount(
  amount: number,
  positive: boolean,
  part: number,
) {
  if (!Number.isFinite(amount) || (positive && amount === 0))
    throw foodPartError("amount_out_of_range", part);
  return amount;
}

/**
 * Sums label nutrition over ingredients, reading each one in order so the first
 * refusal names its position. A nutrient missing from any ingredient stays incomplete.
 */
export function sumIngredients<Item>(
  items: readonly Item[],
  read: (item: Item, part: number) => WeighedIngredient,
) {
  const zero = { amount: 0, part: 1, complete: true };
  const totals: IngredientTotals = {
    kcal: zero,
    protein_g: zero,
    carbs_g: zero,
    fat_g: zero,
    fiber_g: zero,
  };
  let provenance: "label" | "estimated" = "label";
  for (const [index, item] of items.entries()) {
    const part = index + 1;
    const weighed = read(item, part);
    if (weighed.food.kcal === null)
      throw foodPartError("ingredient_kcal_unknown", part);
    if (weighed.provenance === "estimated") provenance = "estimated";
    for (const key of ingredientNutrients) {
      const value = weighed.food[key];
      const total = totals[key];
      if (value === null) {
        totals[key] = { ...total, complete: false };
        continue;
      }
      const contribution = checkedBatchAmount(
        value * weighed.servings,
        value > 0,
        part,
      );
      if (contribution !== 0)
        totals[key] = {
          ...total,
          amount: checkedBatchAmount(total.amount + contribution, true, part),
          part,
        };
    }
  }
  return { totals, provenance };
}
