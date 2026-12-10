import { z as zod } from "zod";
import { scopeDatabase, writeTransaction } from "../db.ts";
import {
  editOwnedFood,
  insertOwnedFood,
  type OwnedFoodValues,
} from "../foods/create.ts";
import { numbersFrom } from "../logging/schemas.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { insertRestaurantVariantFood } from "../queries/restaurant-items/insert-restaurant-variant-food.ts";
import { selectRestaurantItemOwner } from "../queries/restaurant-items/select-restaurant-item-owner.ts";
import { selectRestaurantVariantFood } from "../queries/restaurant-items/select-restaurant-variant-food.ts";
import { selectRestaurantVariantNutrition } from "../queries/restaurant-items/select-restaurant-variant-nutrition.ts";
import { upsertRestaurantItemNutrition } from "../queries/restaurant-items/upsert-restaurant-item-nutrition.ts";
import {
  nutritionFields,
  rangeHolds,
  rangeMessage,
} from "./nutrition-input.ts";

const itemId = zod.number().int().positive();
const variantName = zod.string().trim();
const notFound = () => new OperationError(404, "restaurant_item_not_found");

const measurementInput = zod
  .strictObject({ item_id: itemId, variant: variantName, ...nutritionFields })
  .refine(rangeHolds, rangeMessage);

export const recordRestaurantMeasurement = defineOperation({
  name: "record_restaurant_measurement",
  description:
    'Record weighed nutrition for a restaurant item variant (send variant: "" for the item itself). It replaces any estimate or published value and creates the variant if missing. A saved food stays as it is until promote_restaurant_variant runs again.',
  method: "POST",
  path: "/api/restaurant-items/measurement",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 4096,
  input: measurementInput,
  inputIssues: true,
  output: zod.strictObject({
    item_id: itemId,
    variant: zod.string(),
    provenance: zod.literal("measured"),
    food_id: itemId.nullable(),
  }),
  handler(input, context) {
    const user_id = operationPerson(context).id;
    const now = context.clock.now().toISOString();
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const key = { user_id, item_id: input.item_id, variant: input.variant };
      // The upsert's conflict path does not compare user_id, so ownership is checked first.
      if (
        !selectRestaurantItemOwner(database, { user_id, item_id: key.item_id })
      )
        throw notFound();
      const written = upsertRestaurantItemNutrition(database, {
        ...key,
        kcal: input.kcal,
        kcal_low: input.kcal_low ?? null,
        kcal_high: input.kcal_high ?? null,
        protein_g: input.protein_g ?? null,
        carbs_g: input.carbs_g ?? null,
        fat_g: input.fat_g ?? null,
        fiber_g: input.fiber_g ?? null,
        provenance: "measured",
        source_note: input.source_note,
        now,
      });
      if (!written) throw new Error("Measured nutrition write returned no row");
      const link = selectRestaurantVariantFood(database, key);
      return {
        status: 200,
        body: {
          item_id: key.item_id,
          variant: key.variant,
          provenance: "measured" as const,
          food_id: link?.food_id ?? null,
        },
      };
    });
  },
});

const unpromotable = (reason: string) =>
  new OperationError(409, "variant_not_promotable", {}, [`variant: ${reason}`]);

export const promoteRestaurantVariant = defineOperation({
  name: "promote_restaurant_variant",
  description:
    "Save a measured or published restaurant item variant as an eating-out food, or update the food already saved for it. Promoting again overwrites the food's name, nutrition, source and restaurant, including hand edits; its serving, id and past logs stay. Estimated variants are refused.",
  method: "POST",
  path: "/api/restaurant-items/promote",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  bodyLimit: 4096,
  input: zod.strictObject({ item_id: itemId, variant: variantName }),
  inputIssues: true,
  output: zod.strictObject({ food_id: itemId, created: zod.boolean() }),
  handler(input, context) {
    const user_id = operationPerson(context).id;
    return writeTransaction(context.database, (scope) => {
      const database = scopeDatabase(scope);
      const key = { user_id, item_id: input.item_id, variant: input.variant };
      const item = selectRestaurantItemOwner(database, {
        user_id,
        item_id: key.item_id,
      });
      if (!item) throw notFound();
      const facts = selectRestaurantVariantNutrition(database, key);
      if (!facts) throw unpromotable("not found");
      if (facts.provenance === null || facts.kcal === null)
        throw unpromotable("no nutrition");
      if (facts.provenance === "estimated") throw unpromotable("estimated");
      const food = {
        name: key.variant ? `${item.name} (${key.variant})` : item.name,
        ...numbersFrom(facts),
        provenance: "label" as const,
        // A label food must name a source; the provenance word stands in when the note is empty.
        source: facts.source_note ?? facts.provenance,
        restaurant: item.restaurant_name,
      };
      const link = selectRestaurantVariantFood(database, key);
      if (link) {
        editOwnedFood(scope, { id: link.food_id, user_id }, food);
        return {
          status: 200,
          body: { food_id: link.food_id, created: false },
        };
      }
      const values: OwnedFoodValues = {
        ...food,
        serving_size: 1,
        serving_unit: "order",
        source_food_id: null,
      };
      const inserted = insertOwnedFood(scope, user_id, values);
      if (
        !insertRestaurantVariantFood(database, { ...key, food_id: inserted.id })
      )
        throw new Error("Restaurant variant food link returned no row");
      return { status: 201, body: { food_id: inserted.id, created: true } };
    });
  },
});
