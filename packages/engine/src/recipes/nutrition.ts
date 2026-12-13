import {
  checkedBatchAmount,
  type IngredientNutrient,
  ingredientNutrients,
  sumIngredients,
} from "../foods/ingredients.ts";
import type { readBasisFood } from "../logging/intake.ts";
import type { OperationError } from "../operations/registry.ts";

/** One recipe input read from its food with its servings, or the refusal it earned. */
export type RecipeInputRead =
  | (ReturnType<typeof readBasisFood> & { servings: number })
  | OperationError;

type NutrientTotals = Record<IngredientNutrient, number | null>;

/**
 * Whole-recipe and per-container nutrition from the inputs' labels, with the arithmetic
 * `save_batch_food` uses. The first refused input throws its error, naming its position.
 */
export function recipeNutrition(
  reads: readonly RecipeInputRead[],
  containers: number,
) {
  const { totals } = sumIngredients(reads, (read) => {
    if (!("food" in read)) throw read;
    return read;
  });
  const total = {} as NutrientTotals;
  const perContainer = {} as NutrientTotals;
  for (const key of ingredientNutrients) {
    const entry = totals[key];
    total[key] = entry.complete ? entry.amount : null;
    perContainer[key] = entry.complete
      ? checkedBatchAmount(
          entry.amount / containers,
          entry.amount > 0,
          entry.part,
        )
      : null;
  }
  return { total, per_container: perContainer };
}
