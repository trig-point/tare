import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import {
  checkedBatchAmount,
  type IngredientNutrient,
  ingredientNutrients,
  sumIngredients,
} from "../foods/ingredients.ts";
import {
  findReferenceFood,
  foodPartError,
  gramsToServings,
  readBasisFood,
} from "../logging/intake.ts";
import { OperationError } from "../operations/registry.ts";

type BasisRead = ReturnType<typeof readBasisFood>;
/** A recipe input as stored or sent: one food reference and one amount. */
export interface RecipeInputValue {
  food_id?: number;
  source_food_id?: number;
  grams?: number;
  servings?: number;
}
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

/** Reads each input's food with its servings; a refused input keeps its error beside whatever was read. */
export function readInputs(
  database: Database,
  person: Person,
  inputs: readonly RecipeInputValue[],
): RecipeInputRead[] {
  return inputs.map((input, index) => {
    const part = index + 1;
    const reference =
      input.food_id === undefined
        ? { source_food_id: input.source_food_id as number }
        : { food_id: input.food_id };
    let read: ReturnType<typeof readBasisFood>;
    try {
      read = readBasisFood(database, person, reference, part);
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      // The food may exist with a basis we cannot use; keep it to name the input.
      const food = findReferenceFood(
        database,
        person,
        input.food_id === undefined
          ? { kind: "source_food", id: input.source_food_id as number }
          : { kind: "food", id: input.food_id },
      );
      return { error, food: food ?? undefined };
    }
    try {
      const servings =
        input.grams === undefined
          ? (input.servings as number)
          : gramsToServings(input.grams, read.basis, part);
      return { ...read, servings };
    } catch (error) {
      // Keep the food beside the error so the view can still name it.
      if (error instanceof OperationError) return { ...read, error };
      throw error;
    }
  });
}
