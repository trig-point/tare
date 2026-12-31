import { validStepMarkers } from "@tare/nutrition";
import { z as zod } from "zod";

const text = zod.string().trim().min(1);

/** How a recipe is cooked and where it came from, as sent: left out keeps, null clears. */
export const methodInput = {
  source_url: zod
    .url({ protocol: /^https$/ })
    .startsWith("https://")
    .max(500)
    .nullable()
    .optional(),
  source_name: text.max(120).nullable().optional(),
  source_changes: text.max(500).nullable().optional(),
  steps: zod
    .array(text.max(400).refine(validStepMarkers, "invalid_step"))
    .min(1)
    .max(30)
    .nullable()
    .optional(),
};

export const methodView = {
  source_url: zod.string().nullable(),
  source_name: zod.string().nullable(),
  source_changes: zod.string().nullable(),
  steps: zod.array(zod.string()).nullable(),
};

export type RecipeMethod = zod.output<zod.ZodObject<typeof methodView>>;
type StoredMethod = Omit<RecipeMethod, "steps"> & { steps: string | null };

export function methodOf(recipe: StoredMethod | null): RecipeMethod {
  return {
    source_url: recipe?.source_url ?? null,
    source_name: recipe?.source_name ?? null,
    source_changes: recipe?.source_changes ?? null,
    steps: recipe?.steps
      ? methodView.steps.unwrap().parse(JSON.parse(recipe.steps))
      : null,
  };
}

/** The columns to store after laying the sent fields over the stored ones. */
export function methodColumns(
  stored: StoredMethod | null,
  sent: zod.output<zod.ZodObject<typeof methodInput>>,
): StoredMethod {
  const kept = methodOf(stored);
  const pick = <Name extends keyof RecipeMethod>(name: Name) =>
    sent[name] === undefined ? kept[name] : (sent[name] as RecipeMethod[Name]);
  const steps = pick("steps");
  return {
    source_url: pick("source_url"),
    source_name: pick("source_name"),
    source_changes: pick("source_changes"),
    steps: steps === null ? null : JSON.stringify(steps),
  };
}

export function unmarkedStepsAtScale(
  steps: readonly string[] | null,
  scale: number,
) {
  return (
    scale !== 1 && !!steps?.length && !steps.some((step) => step.includes("{"))
  );
}
