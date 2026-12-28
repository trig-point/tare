import { z } from "zod";
import { api, liveRefresh } from "./api.ts";
import { recipeMethodSchema } from "./week-api.ts";

const field = z
  .union([z.string(), z.number()])
  .transform(String)
  .optional()
  .catch(undefined);
/** The filters as the page's URL holds them; the router reads a bare number as a number. */
export const recipeSearch = z.object({
  text: field,
  slot: field,
  kcal_min: field,
  kcal_max: field,
  protein_min: field,
  exclude: field,
  sort: z.enum(["name", "protein_per_kcal"]).optional().catch(undefined),
});
export type RecipeSearch = z.infer<typeof recipeSearch>;

/** Always sends a sort, so the page is a search and dropped recipes stay out. */
export function recipesPath({ exclude, sort = "name", ...rest }: RecipeSearch) {
  const query = new URLSearchParams({ sort });
  for (const [name, value] of Object.entries(rest))
    if (value?.trim()) query.set(name, value.trim());
  for (const word of exclude?.split(",") ?? [])
    if (word.trim()) query.append("exclude", word.trim());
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
