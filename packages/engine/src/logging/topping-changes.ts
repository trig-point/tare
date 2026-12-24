import type { Database } from "better-sqlite3";
import { OperationError } from "../operations/registry.ts";
import { selectRestaurantFoodVariant } from "../queries/restaurant-items/select-restaurant-food-variant.ts";
import { selectRestaurantVariantDefaultToppings } from "../queries/restaurant-items/select-restaurant-variant-default-toppings.ts";
import { selectRestaurantVariantNutrition } from "../queries/restaurant-items/select-restaurant-variant-nutrition.ts";
import type { SelectFoodResult } from "../queries/select-food.ts";
import { selectIntakeToppingChange } from "../queries/select-intake-topping-change.ts";
import { numbersFrom, type ToppingChange } from "./schemas.ts";

const macros = [
  ["protein_g", "protein"],
  ["carbs_g", "carbs"],
  ["fat_g", "fat"],
] as const;

const refusal = (status: 400 | 409, code: string, message: string) =>
  new OperationError(status, code, {}, [message]);

/** The linked food carrying the item's published per-serving numbers less the changed toppings. */
export function changeToppings(
  database: Database,
  user_id: number,
  food: SelectFoodResult,
  changes: ToppingChange[],
) {
  const link = selectRestaurantFoodVariant(database, {
    user_id,
    food_id: food.id,
  });
  if (!link)
    throw refusal(
      409,
      "topping_food_unlinked",
      "Topping changes need a food saved from a restaurant item. Promote the item first.",
    );
  const key = { user_id, ...link };
  const facts = selectRestaurantVariantNutrition(database, key);
  if (facts?.provenance !== "published")
    throw refusal(
      409,
      "topping_item_not_published",
      "This item's numbers are not the published ones, so a topping cannot be taken off. You can still log it without changes.",
    );
  const toppings = selectRestaurantVariantDefaultToppings(database, key);
  const seen = new Set<string>();
  const changed = changes.map(({ name, amount }) => {
    if (seen.has(name))
      throw refusal(400, "topping_repeated", `${name} is listed twice.`);
    seen.add(name);
    const topping = toppings.find((entry) => entry.name === name);
    if (!topping) {
      const names = toppings.map((entry) => entry.name).join(", ");
      throw refusal(
        400,
        "topping_unknown",
        `No topping called ${name} on this item. ${names ? `It comes with: ${names}.` : "It lists no toppings."}`,
      );
    }
    return { topping, amount, share: amount === "none" ? 1 : 0.5 };
  });

  const values = numbersFrom(facts);
  const notes = [
    changed
      .map(
        ({ topping, amount }) =>
          `${amount === "none" ? "no" : "half"} ${topping.name}`,
      )
      .join(", "),
  ];
  const less = (
    value: number | null,
    nutrient: "kcal" | "protein_g" | "carbs_g" | "fat_g",
  ) =>
    value === null
      ? null
      : Math.max(
          0,
          changed.reduce(
            (left, { topping, share }) =>
              left - (topping[nutrient] ?? 0) * share,
            value,
          ),
        );
  values.kcal = less(values.kcal, "kcal");
  values.kcal_low = less(values.kcal_low, "kcal");
  values.kcal_high = less(values.kcal_high, "kcal");
  for (const [nutrient, label] of macros) {
    if (values[nutrient] === null) continue;
    const unlisted = changed.filter(
      ({ topping }) => topping[nutrient] === null,
    );
    if (unlisted.length === 0)
      values[nutrient] = less(values[nutrient], nutrient);
    else
      notes.push(
        `${label} not reduced: no value for ${unlisted.map(({ topping }) => topping.name).join(", ")}`,
      );
  }
  const stored = {
    ...values,
    provenance: "label",
    source: facts.source_note ?? "published",
  };
  return {
    food: { ...food, ...stored },
    stored,
    note: notes.join("; "),
  };
}

/** A changed entry's own per-serving values in place of the food's; null for any other entry. */
export function toppingChangedFood(
  database: Database,
  entry: { user_id: number; id: number; name: string | null },
  food: SelectFoodResult,
) {
  const change = selectIntakeToppingChange(database, {
    user_id: entry.user_id,
    intake_id: entry.id,
  });
  return change && { ...food, ...change, name: entry.name ?? food.name };
}
