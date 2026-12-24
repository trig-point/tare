import { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { clearRestaurantVariantGone } from "../queries/restaurant-items/clear-restaurant-variant-gone.ts";
import { markRestaurantItemsGone } from "../queries/restaurant-items/mark-restaurant-items-gone.ts";
import { markRestaurantVariantsGone } from "../queries/restaurant-items/mark-restaurant-variants-gone.ts";
import { upsertRestaurant } from "../queries/restaurant-items/upsert-restaurant.ts";
import { upsertRestaurantDistance } from "../queries/restaurant-items/upsert-restaurant-distance.ts";
import { upsertRestaurantItem } from "../queries/restaurant-items/upsert-restaurant-item.ts";
import { upsertRestaurantItemNutrition } from "../queries/restaurant-items/upsert-restaurant-item-nutrition.ts";
import { upsertRestaurantItemPrice } from "../queries/restaurant-items/upsert-restaurant-item-price.ts";
import { listRestaurantCatalog } from "./catalog.ts";
import {
  promoteRestaurantVariant,
  recordRestaurantMeasurement,
} from "./measurement.ts";
import {
  amount,
  nutritionFields,
  rangeHolds,
  rangeMessage,
  text,
} from "./nutrition-input.ts";
import { listRestaurantPicks } from "./picks.ts";
import {
  onByDefaultRule,
  replaceToppings,
  type ToppingList,
  toppingList,
  toppingListRule,
} from "./toppings.ts";

const count = zod.number().int().nonnegative();

const nutrition = zod
  .strictObject({
    ...nutritionFields,
    provenance: zod.enum(["measured", "published", "estimated"]),
  })
  .refine(rangeHolds, rangeMessage);
const variant = zod.strictObject({
  variant: zod.string().trim(),
  price_cents: count.optional(),
  nutrition: nutrition.optional(),
  toppings: toppingList.optional().describe(toppingListRule),
});
const item = zod.strictObject({
  source_id: text,
  name: text,
  description: text.optional(),
  category: text.optional(),
  variants: zod.array(variant),
});
const restaurant = zod.strictObject({
  source: text,
  source_id: text,
  name: text,
  distances: zod.array(zod.strictObject({ place: text, miles: amount })),
  complete: zod.boolean(),
  items: zod.array(item),
});
const batch = zod.strictObject({ restaurants: zod.array(restaurant) });

// The provenance order (measured, published, estimated) is enforced in the nutrition upsert's SQL.
export const importRestaurantItems = defineOperation({
  name: "import_restaurant_items",
  description: `Import restaurant menu items in a batch. Send complete only when the batch lists the restaurant's whole menu. ${onByDefaultRule} ${toppingListRule}`,
  method: "POST",
  path: "/api/restaurant-items/import",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 1_048_576,
  input: batch,
  inputRejection(error) {
    const [issue] = error.issues;
    const path = issue?.path.join(".") || "batch";
    return new OperationError(400, "invalid_batch", {}, [
      `${path}: ${issue?.message ?? "invalid"}`,
    ]);
  },
  output: zod.strictObject({
    restaurants: count,
    items: count,
    items_gone: count,
    nutrition_saved: count,
    nutrition_skipped: count,
    toppings_saved: count,
    toppings_skipped: count,
  }),
  handler(input, context) {
    const user_id = operationPerson(context).id;
    const now = context.clock.now().toISOString();
    const body = {
      restaurants: 0,
      items: 0,
      items_gone: 0,
      nutrition_saved: 0,
      nutrition_skipped: 0,
      toppings_saved: 0,
      toppings_skipped: 0,
    };
    writeTransaction(context.database, () => {
      const { database } = context;
      // The last list sent for a variant wins, once every price and nutrition write has made its row.
      const toppingLists = new Map<string, ToppingList>();
      for (const menu of input.restaurants) {
        const saved = upsertRestaurant(database, {
          user_id,
          source: menu.source,
          source_id: menu.source_id,
          name: menu.name,
        });
        if (!saved) throw new Error("Restaurant upsert returned no row");
        body.restaurants += 1;
        for (const { place, miles } of menu.distances)
          upsertRestaurantDistance(database, {
            user_id,
            restaurant_id: saved.id,
            place,
            miles,
          });
        // A repeated source_id keeps the last entry, as its upsert does.
        const lastEntries = new Map<string, [number, string[]]>();
        for (const entry of menu.items) {
          const row = upsertRestaurantItem(database, {
            user_id,
            restaurant_id: saved.id,
            source_id: entry.source_id,
            name: entry.name,
            description: entry.description ?? null,
            category: entry.category ?? null,
            now,
          });
          if (!row) throw new Error("Item upsert returned no row");
          lastEntries.set(entry.source_id, [
            row.id,
            entry.variants.map((option) => option.variant),
          ]);
          body.items += 1;
          for (const option of entry.variants) {
            const key = { user_id, item_id: row.id, variant: option.variant };
            clearRestaurantVariantGone(database, key);
            if (option.price_cents !== undefined)
              upsertRestaurantItemPrice(database, {
                ...key,
                price_cents: option.price_cents,
              });
            if (option.toppings)
              toppingLists.set(JSON.stringify([row.id, option.variant]), {
                item_id: row.id,
                variant: option.variant,
                toppings: option.toppings,
              });
            const facts = option.nutrition;
            if (!facts) continue;
            const written = upsertRestaurantItemNutrition(database, {
              ...key,
              kcal: facts.kcal,
              kcal_low: facts.kcal_low ?? null,
              kcal_high: facts.kcal_high ?? null,
              protein_g: facts.protein_g ?? null,
              carbs_g: facts.carbs_g ?? null,
              fat_g: facts.fat_g ?? null,
              fiber_g: facts.fiber_g ?? null,
              provenance: facts.provenance,
              source_note: facts.source_note,
              now,
            });
            if (written) body.nutrition_saved += 1;
            else body.nutrition_skipped += 1;
          }
        }
        if (menu.complete) {
          for (const [item_id, variants] of lastEntries.values())
            markRestaurantVariantsGone(
              database,
              { now },
              { user_id, item_id, present_variants: JSON.stringify(variants) },
            );
          body.items_gone += markRestaurantItemsGone(
            database,
            { now },
            {
              user_id,
              restaurant_id: saved.id,
              present_source_ids: JSON.stringify(
                menu.items.map((entry) => entry.source_id),
              ),
            },
          ).length;
        }
      }
      for (const list of toppingLists.values()) {
        const saved = replaceToppings(database, user_id, list);
        body[saved ? "toppings_saved" : "toppings_skipped"] +=
          list.toppings.length;
      }
    });
    return { status: 200, body };
  },
});

export const restaurantItemOperations = [
  importRestaurantItems,
  listRestaurantPicks,
  listRestaurantCatalog,
  recordRestaurantMeasurement,
  promoteRestaurantVariant,
];
