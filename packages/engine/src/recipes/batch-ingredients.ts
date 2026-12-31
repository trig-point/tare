import { amountFor, roundedAmount } from "@tare/nutrition";
import { gramStep, servingStep } from "../prep/amounts.ts";
import type { ListRecipeInputsResult } from "../queries/list-recipe-inputs.ts";
import type { ListPrepBatchInputsResult } from "../queries/prep/list-prep-batch-inputs.ts";
import type { RecipeInputRead } from "./nutrition.ts";

export function batchInputsMatch(
  current: readonly ListRecipeInputsResult[],
  reads: readonly RecipeInputRead[],
  stored: readonly ListPrepBatchInputsResult[],
  scale: number,
): boolean {
  if (current.length !== stored.length || current.length !== reads.length)
    return false;
  return current.every((input, index) => {
    const batch = stored[index];
    const read = reads[index];
    if (
      !batch ||
      !read ||
      input.position !== batch.position ||
      input.food_id !== batch.food_id ||
      input.source_food_id !== batch.source_food_id
    )
      return false;
    if (read.food?.kcal === 0) return true;
    if (read.error || read.food.kcal === null) return false;
    const gramInput = input.grams !== null;
    let storedAmount = gramInput ? batch.grams : batch.servings;
    if (gramInput && storedAmount === null) {
      const converted = amountFor(batch.servings, "g", read.basis);
      if (!converted.ok) return false;
      storedAmount = converted.value;
    }
    if (storedAmount === null) return false;
    const baseAmount = gramInput ? input.grams : input.servings;
    if (baseAmount === null) return false;
    const step = gramInput ? gramStep : servingStep(read.basis.amount);
    if (roundedAmount(baseAmount, step, scale) === storedAmount) return true;
    const tolerance = Math.max(
      gramInput ? gramStep : 0.25,
      storedAmount * 0.05,
    );
    return Math.abs(baseAmount * scale - storedAmount) <= tolerance;
  });
}
