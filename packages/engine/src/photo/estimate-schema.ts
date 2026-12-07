import { z } from "zod";
import { nutrientFields } from "../logging/schemas.ts";

export const photoLabel = z.strictObject({
  serving_size: z.number().positive(),
  serving_unit: z.string().trim().min(1).max(64),
  kcal: nutrientFields.kcal,
  protein_g: nutrientFields.protein_g,
  carbs_g: nutrientFields.carbs_g,
  fat_g: nutrientFields.fat_g,
  fiber_g: nutrientFields.fiber_g,
});

function hasNutrients({
  kcal,
  protein_g,
  carbs_g,
  fat_g,
  fiber_g,
}: z.infer<typeof photoLabel>) {
  return [kcal, protein_g, carbs_g, fat_g, fiber_g].some(
    (value) => value !== null,
  );
}
export const readableLabel = photoLabel.refine(hasNutrients);
const emptyLabel = photoLabel.refine((label) => !hasNutrients(label));

const grams = z.number().positive().max(5000);
const food = {
  name: z.string().trim().min(1).max(120),
  search_query: z.string().trim().min(1).max(200),
};
const weighed = z
  .object({
    ...food,
    packaged: z.boolean().optional(),
    label: z.union([z.null(), emptyLabel]).optional(),
    grams,
    grams_low: grams,
    grams_high: grams,
  })
  .refine(
    (part) => part.grams_low <= part.grams && part.grams <= part.grams_high,
  )
  .transform(({ label, ...part }) => ({
    ...part,
    ...(label !== undefined && { label: null }),
  }));
const labeled = z.object({
  ...food,
  packaged: z.literal(true),
  label: readableLabel,
});

export const photoEstimate = z.object({
  parts: z.array(z.union([labeled, weighed])).max(12),
});
