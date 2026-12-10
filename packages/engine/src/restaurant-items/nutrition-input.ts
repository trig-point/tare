import { z as zod } from "zod";

export const text = zod.string().trim().min(1);
export const amount = zod.number().nonnegative();

/** Nutrition keys shared by the import and the measurement; each caller adds its own provenance rule. */
export const nutritionFields = {
  kcal: amount,
  kcal_low: amount.optional(),
  kcal_high: amount.optional(),
  protein_g: amount.optional(),
  carbs_g: amount.optional(),
  fat_g: amount.optional(),
  fiber_g: amount.optional(),
  source_note: text,
};

export const rangeMessage = "kcal range must hold kcal";

export function rangeHolds({
  kcal,
  kcal_low,
  kcal_high,
}: {
  kcal: number;
  kcal_low?: number | undefined;
  kcal_high?: number | undefined;
}) {
  return (
    (kcal_low === undefined) === (kcal_high === undefined) &&
    (kcal_low === undefined ||
      (kcal_low <= kcal && kcal <= (kcal_high as number)))
  );
}
