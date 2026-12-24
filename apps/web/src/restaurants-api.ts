import { z } from "zod";
import { api } from "./api.ts";

const number = z.number().nullable();
export const catalogRowSchema = z.object({
  restaurant_id: z.number(),
  restaurant: z.string(),
  item_id: z.number(),
  item: z.string(),
  category: z.string().nullable(),
  description: z.string().nullable(),
  last_seen: z.string(),
  variant: z.string(),
  price_cents: number,
  uses_base_price: z.boolean(),
  kcal: number,
  kcal_low: number,
  kcal_high: number,
  protein_g: number,
  carbs_g: number,
  fat_g: number,
  protein_per_100_kcal: number,
  protein_per_dollar: number,
  value_score: number,
  provenance: z.enum(["measured", "published", "estimated"]).nullable(),
  source_note: z.string().nullable(),
  label: z.string().nullable(),
  savings_line: z.string().nullable(),
});
export type CatalogRow = z.infer<typeof catalogRowSchema>;
const catalogSchema = z.object({
  rows: z.array(catalogRowSchema),
  distances: z.array(
    z.object({
      restaurant_id: z.number(),
      place: z.string(),
      miles: z.number(),
    }),
  ),
});
export type Catalog = z.infer<typeof catalogSchema>;

export const restaurantsKey = (person: number) =>
  ["restaurant-catalog", person] as const;

export async function readRestaurantCatalog(signal: AbortSignal) {
  return catalogSchema.parse(await api("/api/restaurant-items", { signal }));
}
