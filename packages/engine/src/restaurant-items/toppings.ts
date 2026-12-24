import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { deleteRestaurantVariantToppings } from "../queries/restaurant-items/delete-restaurant-variant-toppings.ts";
import { insertRestaurantVariantTopping } from "../queries/restaurant-items/insert-restaurant-variant-topping.ts";
import { selectRestaurantDefaultToppings } from "../queries/restaurant-items/select-restaurant-default-toppings.ts";
import { selectRestaurantVariantNutrition } from "../queries/restaurant-items/select-restaurant-variant-nutrition.ts";
import { amount, text } from "./nutrition-input.ts";

/** A smaller saving is not worth a line. */
const toppingSavingMinKcal = 50;
const toppingSavingLimit = 2;

export const onByDefaultRule =
  "on_by_default is true only when the topping comes on this exact variant and is counted in its listed calories.";
export const toppingListRule =
  "Leaving toppings out keeps the stored list, and [] clears it.";

const topping = zod.strictObject({
  name: text,
  serving: text,
  kcal: amount,
  protein_g: amount.optional(),
  carbs_g: amount.optional(),
  fat_g: amount.optional(),
  provenance: zod.literal("published"),
  source_note: text,
  on_by_default: zod.boolean().describe(onByDefaultRule),
});

export const toppingList = zod.array(topping).superRefine((list, context) => {
  const names = new Set<string>();
  for (const [index, { name }] of list.entries()) {
    if (names.has(name))
      context.addIssue({
        code: "custom",
        path: [index, "name"],
        message: "duplicate topping name",
      });
    names.add(name);
  }
});

export type ToppingList = {
  item_id: number;
  variant: string;
  toppings: zod.infer<typeof toppingList>;
};

/** Replaces one variant's list; false when the variant has no row, which a list never creates. */
export function replaceToppings(
  database: Database,
  user_id: number,
  { item_id, variant, toppings }: ToppingList,
) {
  const key = { user_id, item_id, variant };
  if (!selectRestaurantVariantNutrition(database, key)) return false;
  deleteRestaurantVariantToppings(database, key);
  for (const entry of toppings)
    insertRestaurantVariantTopping(database, {
      ...key,
      name: entry.name,
      serving: entry.serving,
      kcal: entry.kcal,
      protein_g: entry.protein_g ?? null,
      carbs_g: entry.carbs_g ?? null,
      fat_g: entry.fat_g ?? null,
      provenance: entry.provenance,
      source_note: entry.source_note,
      on_by_default: entry.on_by_default ? 1 : 0,
    });
  return true;
}

export const toppingSaving = zod.strictObject({
  name: zod.string(),
  full_kcal: zod.number(),
  half_kcal: zod.number(),
});

/** Reads the items' toppings once and returns a lookup of each variant's largest savings. */
export function toppingSavings(
  database: Database,
  user_id: number,
  item_ids: number[],
) {
  const rows = selectRestaurantDefaultToppings(database, {
    user_id,
    item_ids: JSON.stringify(item_ids),
  })
    .filter((row) => row.kcal >= toppingSavingMinKcal)
    .sort(
      (left, right) =>
        right.kcal - left.kcal || (left.name < right.name ? -1 : 1),
    );
  const byVariant = Map.groupBy(rows, (row) =>
    JSON.stringify([row.item_id, row.variant]),
  );
  return (item_id: number, variant: string) => {
    const savings = (byVariant.get(JSON.stringify([item_id, variant])) ?? [])
      .slice(0, toppingSavingLimit)
      .map(({ name, kcal }) => ({
        name,
        full_kcal: kcal,
        half_kcal: kcal / 2,
      }));
    const line = savings
      .map(
        (saving) =>
          `No ${saving.name} saves ${Math.round(saving.full_kcal)} kcal, half saves ${Math.round(saving.half_kcal)}`,
      )
      .join("; ");
    return { savings, savings_line: line || null };
  };
}
