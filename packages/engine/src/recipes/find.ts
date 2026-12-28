import { z as zod } from "zod";

const word = zod.string().trim().min(1).max(60);
const perContainer = zod.number().min(0).max(100_000);

// Split here so every caller gets one rule: commas separate foods.
const excludedFoods = zod
  .string()
  .transform((entry) =>
    entry
      .split(",")
      .map((term) => term.trim())
      .filter(Boolean),
  )
  .pipe(zod.array(word).min(1));

/** The optional filters and order of `list_recipes`, all per container. */
export const findInput = {
  text: word.optional(),
  slot: word.optional(),
  kcal_min: perContainer.optional(),
  kcal_max: perContainer.optional(),
  protein_min: perContainer.optional(),
  exclude: zod
    .array(excludedFoods)
    .min(1)
    .max(20)
    .transform((entries) => entries.flat())
    .pipe(zod.array(word).max(20))
    .optional(),
  sort: zod.enum(["name", "protein_per_kcal"]).optional(),
};
export type FindInput = zod.output<zod.ZodObject<typeof findInput>>;

export const leftOutView = zod.strictObject({
  unknown_nutrition: zod.number().int().nonnegative(),
  unknown_ingredient: zod.number().int().nonnegative(),
});

const numberText = /^\d+(\.\d+)?$/;
const numbers = new Set(["kcal_min", "kcal_max", "protein_min"]);

/** A query string carries only text; anything that does not read cleanly is left for the input schema to refuse. */
export function findQuery(query: Record<string, string[]>) {
  return Object.fromEntries(
    Object.entries(query).map(([name, values]) => {
      if (name === "exclude") return [name, values];
      const [value = ""] = values;
      if (values.length > 1) return [name, values];
      return [
        name,
        numbers.has(name) && numberText.test(value) ? Number(value) : value,
      ];
    }),
  );
}

interface Findable {
  id: number;
  name: string;
  slot: string;
  state: "draft" | "approved" | "dropped";
  inputs: readonly { food_name: string | null }[];
  nutrition: {
    per_container: { kcal: number | null; protein_g: number | null };
  } | null;
}

const fold = (value: string) => value.normalize("NFC").toLowerCase();

function density(recipe: Findable) {
  const kcal = recipe.nutrition?.per_container.kcal ?? null;
  const protein = recipe.nutrition?.per_container.protein_g ?? null;
  // Unknown ranks below every known value instead of counting as zero.
  if (kcal === null || protein === null) return -1;
  if (kcal === 0) return protein > 0 ? Number.MAX_VALUE : 0;
  return protein / kcal;
}

export function findRecipes<Recipe extends Findable>(
  recipes: readonly Recipe[],
  filters: FindInput,
) {
  const text = filters.text && fold(filters.text);
  const slot = filters.slot && fold(filters.slot);
  const excluded = filters.exclude?.map(fold) ?? [];
  const leftOut = { unknown_nutrition: 0, unknown_ingredient: 0 };
  const found = recipes.filter((recipe) => {
    if (recipe.state === "dropped") return false;
    if (slot && fold(recipe.slot) !== slot) return false;
    const names = recipe.inputs.map((input) => fold(input.food_name ?? ""));
    if (
      text &&
      ![fold(recipe.name), ...names].some((name) => name.includes(text))
    )
      return false;
    if (names.some((name) => excluded.some((item) => name.includes(item))))
      return false;
    if (excluded.length > 0 && names.includes("")) {
      leftOut.unknown_ingredient += 1;
      return false;
    }
    const bounds = [
      ["kcal", filters.kcal_min, filters.kcal_max],
      ["protein_g", filters.protein_min, undefined],
    ] as const;
    for (const [key, min, max] of bounds) {
      if (min === undefined && max === undefined) continue;
      const value = recipe.nutrition?.per_container[key] ?? null;
      if (value === null) {
        leftOut.unknown_nutrition += 1;
        return false;
      }
      if (value < (min ?? value) || value > (max ?? value)) return false;
    }
    return true;
  });
  const byName = (left: Recipe, right: Recipe) =>
    left.name.localeCompare(right.name, "en") || left.id - right.id;
  found.sort(
    filters.sort === "protein_per_kcal"
      ? (left, right) => density(right) - density(left) || byName(left, right)
      : byName,
  );
  return { recipes: found, left_out: leftOut };
}
