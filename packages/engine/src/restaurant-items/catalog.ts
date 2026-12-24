import { z as zod } from "zod";
import { defineOperation, operationPerson } from "../operations/registry.ts";
import { selectRestaurantCatalog } from "../queries/restaurant-items/select-restaurant-catalog.ts";
import { selectRestaurantCatalogDistances } from "../queries/restaurant-items/select-restaurant-catalog-distances.ts";
import {
  estimateLabel,
  priceWithFallback,
  proteinPer100Kcal,
  proteinPerDollar,
  valueScore,
} from "./picks.ts";
import { toppingSavings } from "./toppings.ts";

const number = zod.number().nullable();
const catalogRow = zod.strictObject({
  restaurant_id: zod.number().int(),
  restaurant: zod.string(),
  item_id: zod.number().int(),
  item: zod.string(),
  category: zod.string().nullable(),
  description: zod.string().nullable(),
  last_seen: zod.string(),
  variant: zod.string(),
  price_cents: zod.number().int().nullable(),
  uses_base_price: zod.boolean(),
  kcal: number,
  kcal_low: number,
  kcal_high: number,
  protein_g: number,
  carbs_g: number,
  fat_g: number,
  protein_per_100_kcal: number,
  protein_per_dollar: number,
  value_score: number,
  provenance: zod.enum(["measured", "published", "estimated"]).nullable(),
  source_note: zod.string().nullable(),
  label: zod.string().nullable(),
  savings_line: zod.string().nullable(),
});

export const listRestaurantCatalog = defineOperation({
  name: "list_restaurant_catalog",
  description:
    "List every live restaurant item variant with value scores and saved distances, for the browse page.",
  method: "GET",
  path: "/api/restaurant-items",
  modes: ["access", "fallback"],
  callerClass: "browser",
  admin: false,
  input: zod.strictObject({}),
  output: zod.strictObject({
    rows: zod.array(catalogRow),
    distances: zod.array(
      zod.strictObject({
        restaurant_id: zod.number().int(),
        place: zod.string(),
        miles: zod.number(),
      }),
    ),
  }),
  handler(_request, context) {
    const user_id = operationPerson(context).id;
    const stored = selectRestaurantCatalog(context.database, { user_id });
    const savingsFor = toppingSavings(
      context.database,
      user_id,
      stored.map((row) => row.item_id),
    );
    const rows = stored.map((row) => {
      const { price_cents, uses_base_price } = priceWithFallback(
        row.price_cents,
        row.base_price_cents,
      );
      return {
        restaurant_id: row.restaurant_id,
        restaurant: row.restaurant_name,
        item_id: row.item_id,
        item: row.item_name,
        category: row.category,
        description: row.description,
        last_seen: row.last_seen,
        variant: row.variant ?? "",
        price_cents,
        uses_base_price,
        kcal: row.kcal,
        kcal_low: row.kcal_low,
        kcal_high: row.kcal_high,
        protein_g: row.protein_g,
        carbs_g: row.carbs_g,
        fat_g: row.fat_g,
        protein_per_100_kcal: proteinPer100Kcal(row.protein_g, row.kcal),
        protein_per_dollar: proteinPerDollar(row.protein_g, price_cents),
        value_score: valueScore(row.protein_g, row.kcal, price_cents),
        provenance: row.provenance as
          | "measured"
          | "published"
          | "estimated"
          | null,
        source_note: row.source_note,
        label: row.provenance === "estimated" ? estimateLabel : null,
        savings_line: savingsFor(row.item_id, row.variant ?? "").savings_line,
      };
    });
    const distances = selectRestaurantCatalogDistances(context.database, {
      user_id,
    });
    return { status: 200, body: { rows, distances } };
  },
});
