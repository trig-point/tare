import { z } from "zod";
import { api, liveRefresh } from "./api.ts";
import { recipeMethodSchema } from "./week-api.ts";

const value = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const field = value.optional();
const searchSchema = z.object({
  text: field,
  slot: field,
  kcal_min: field,
  kcal_max: field,
  protein_min: field,
  exclude: z
    .union([value.transform((entry) => [entry]), z.array(value)])
    .optional(),
  sort: z.enum(["name", "protein_per_kcal"]).optional(),
});
export type RecipeSearch = z.infer<typeof searchSchema>;

/** The filters as the page's URL holds them, or null when one cannot be read. Unknown keys are dropped. */
export const readSearch = (search: unknown) =>
  searchSchema.safeParse(search).data ?? null;

/** Always sends a sort, so the page is a search and dropped recipes stay out. */
export function recipesPath({ exclude, sort = "name", ...rest }: RecipeSearch) {
  const query = new URLSearchParams({ sort });
  for (const [name, text] of Object.entries(rest))
    if (text?.trim()) query.set(name, text.trim());
  for (const entry of exclude ?? [])
    if (entry.trim()) query.append("exclude", entry.trim());
  return `/api/recipes?${query}`;
}

const recipes = z.object({
  recipes: z.array(
    recipeMethodSchema.extend({
      id: z.number(),
      name: z.string(),
      slot: z.string(),
      state: z.enum(["draft", "approved", "dropped"]),
      inputs: z.array(
        z.object({
          food_name: z.string().nullable(),
          amount: z.string(),
          note: z.string().nullable(),
        }),
      ),
      nutrition: z
        .object({
          per_container: z.object({
            kcal: z.number().nullable(),
            protein_g: z.number().nullable(),
          }),
        })
        .nullable(),
    }),
  ),
  left_out: z
    .object({ unknown_nutrition: z.number(), unknown_ingredient: z.number() })
    .optional(),
});
export type Recipes = z.infer<typeof recipes>;

export const recipesQuery = (person: number, search: RecipeSearch) => {
  const path = recipesPath(search);
  return {
    queryKey: ["recipes", person, path] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      recipes.parse(await api(path, { signal })),
    ...liveRefresh,
  };
};
