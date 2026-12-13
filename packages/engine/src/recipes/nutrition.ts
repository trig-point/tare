import {
  checkedBatchAmount,
  type IngredientNutrient,
  ingredientNutrients,
  sumIngredients,
} from "../foods/ingredients.ts";
import { foodPartError, type readBasisFood } from "../logging/intake.ts";
import type { OperationError } from "../operations/registry.ts";

type BasisRead = ReturnType<typeof readBasisFood>;
/** One recipe input read from its food with its servings, or its refusal beside whatever was read. */
export type RecipeInputRead =
  | (BasisRead & { servings: number; error?: undefined })
  | (Partial<BasisRead> & { error: OperationError });

type NutrientTotals = Record<IngredientNutrient, number | null>;

/**
 * Whole-recipe and per-container nutrition from the inputs' labels, with the arithmetic
 * `save_batch_food` uses. The first refused input throws its error, naming its position.
 */
export function recipeNutrition(
  reads: readonly RecipeInputRead[],
  containers: number,
) {
  const { totals, provenance } = sumIngredients(reads, (read) => {
    if (read.error) throw read.error;
    return read;
  });
  for (const [index, read] of reads.entries())
    if (read.food?.protein_g === null)
      throw foodPartError("ingredient_protein_unknown", index + 1);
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
  return { total, per_container: perContainer, provenance };
}
