import { renderSteps } from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import {
  defineOperation,
  type Operation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { orderOperations } from "../orders/operations.ts";
import { shoppingContext } from "../pantry/shopping.ts";
import { pantrySuggestionContext } from "../pantry/suggestions.ts";
import { boughtSchema } from "../prep/mark-bought.ts";
import { listRecipeInputs } from "../queries/list-recipe-inputs.ts";
import { listPrepBatchInputs } from "../queries/prep/list-prep-batch-inputs.ts";
import { listWeekBatches } from "../queries/prep/list-week-batches.ts";
import { listWeekContainers } from "../queries/prep/list-week-containers.ts";
import { selectRecipe } from "../queries/select-recipe.ts";
import { batchInputsMatch } from "../recipes/batch-ingredients.ts";
import { methodOf, methodView } from "../recipes/method.ts";
import { readInputs } from "../recipes/nutrition.ts";
import { recipeOperations } from "../recipes/operations.ts";
import { listRestaurantPicks } from "../restaurant-items/picks.ts";
import { readWeekPlannedItems } from "./items.ts";
import { readDayPlan } from "./operations.ts";
import { planOrderOperations } from "./order-operations.ts";
import { placedGroceryOrders } from "./prep-grocery-orders.ts";
import { plannedItemSchema, planSchema } from "./schema.ts";
import { planWeekOperations, weekSchema } from "./week-operations.ts";
import { findWeek, personToday } from "./weeks.ts";

const pickCount = 10;

export function named(operations: Operation[], name: string) {
  const found = operations.find((operation) => operation.name === name);
  if (!found) throw new Error(`Operation ${name} is missing`);
  return found;
}
const readSettings = named(planWeekOperations, "read_plan_settings");
export const readWeek = named(planWeekOperations, "read_plan_week");
export const readIntents = named(planOrderOperations, "read_order_intents");
const listRecipes = named(recipeOperations, "list_recipes");
const listMeals = named(orderOperations, "list_meals_on_hand");

/** One field of an operation's output object, so the context reuses the schema each read already answers with. */
export function field(operation: Operation, key: string): zod.ZodType {
  const shape = (operation.output as zod.ZodObject).shape as Record<
    string,
    zod.ZodType | undefined
  >;
  const found = shape[key];
  if (!found) throw new Error(`${operation.name} has no ${key}`);
  return found;
}
export async function run<Body>(
  operation: Operation,
  input: object,
  context: OperationContext,
) {
  const result = await operation.handler(operation.input.parse(input), context);
  return result.body as Body;
}

export const available = <Data extends zod.ZodType>(data: Data) =>
  zod.union([
    zod.strictObject({ status: zod.literal("available"), data }),
    zod.strictObject({
      status: zod.literal("unavailable"),
      reason: zod.string(),
    }),
  ]);
export const ready = <Data>(data: Data) => ({
  status: "available" as const,
  data,
});
export const unavailable = (reason: string) => ({
  status: "unavailable" as const,
  reason,
});
/** A part that cannot be read for this person says why; any other failure is a real error. */
function unavailableFrom(caught: unknown) {
  if (
    caught instanceof OperationError &&
    (caught.code === "forbidden" || caught.code.startsWith("pantry_"))
  )
    return unavailable(caught.code);
  throw caught;
}

const identifier = zod.number().int().positive();
export const batchSchema = zod.strictObject({
  id: identifier,
  recipe_id: identifier,
  recipe_name: zod.string(),
  slot: zod.string(),
  prep_day: zod.iso.date(),
  step: zod.enum(["planned", "bought", "cooked"]),
  bought: boughtSchema.nullable(),
  scale: zod.number().positive(),
  ...methodView,
  original_size_steps: zod.boolean(),
  recipe_changed: zod.boolean(),
  food_id: identifier,
  per_container: zod.strictObject({
    kcal: zod.number().nullable(),
    protein_g: zod.number().nullable(),
    carbs_g: zod.number().nullable(),
    fat_g: zod.number().nullable(),
    fiber_g: zod.number().nullable(),
  }),
  inputs: zod.array(
    zod.strictObject({
      position: zod.number().int().nonnegative(),
      food_name: zod.string(),
      amount: zod.string(),
      note: zod.string().nullable(),
    }),
  ),
  containers: zod.array(
    zod.strictObject({
      id: identifier,
      number: identifier,
      state: zod.enum([
        "planned_prep",
        "fridge",
        "frozen",
        "eaten",
        "discarded",
      ]),
      revision: identifier,
      planned_item_id: identifier.nullable(),
    }),
  ),
});

export function weekBatches(
  database: Database,
  person: Person,
  weekStart: string,
) {
  const userId = person.id;
  const key = { user_id: userId, week_start: weekStart };
  const recipeInputs = listRecipeInputs(database, { user_id: userId });
  const containers = listWeekContainers(database, key);
  return listWeekBatches(database, key).map((batch) => {
    const method = methodOf(
      selectRecipe(database, { user_id: userId, id: batch.recipe_id }) ?? null,
    );
    const storedInputs = listPrepBatchInputs(database, {
      user_id: userId,
      batch_id: batch.id,
    });
    const current = recipeInputs.filter(
      (input) => input.recipe_id === batch.recipe_id,
    );
    const reads = readInputs(
      database,
      person,
      current.map((input) => ({
        ...(input.food_id === null
          ? { source_food_id: input.source_food_id as number }
          : { food_id: input.food_id }),
        ...(input.grams === null
          ? { servings: input.servings as number }
          : { grams: input.grams }),
      })),
    );
    const recipeChanged = !batchInputsMatch(
      current,
      reads,
      storedInputs,
      batch.scale,
    );
    return {
      id: batch.id,
      recipe_id: batch.recipe_id,
      recipe_name: batch.recipe_name,
      slot: batch.slot,
      prep_day: batch.prep_day,
      step: batch.step,
      bought:
        batch.purchase_id === null
          ? null
          : {
              id: batch.purchase_id,
              source: batch.purchase_source,
              at: batch.purchase_at,
            },
      scale: batch.scale,
      ...method,
      steps:
        method.steps === null
          ? null
          : renderSteps(method.steps, recipeChanged ? 1 : batch.scale),
      recipe_changed: recipeChanged,
      original_size_steps:
        batch.scale !== 1 &&
        !!method.steps?.length &&
        !method.steps.some((step) => step.includes("{")),
      food_id: batch.food_id,
      per_container: {
        kcal: batch.kcal,
        protein_g: batch.protein_g,
        carbs_g: batch.carbs_g,
        fat_g: batch.fat_g,
        fiber_g: batch.fiber_g,
      },
      inputs: storedInputs.map((input) => ({
        position: input.position,
        food_name: input.food_name,
        amount: input.amount_text,
        note: input.note,
      })),
      containers: containers
        .filter((container) => container.batch_id === batch.id)
        .map(({ batch_id: _batch, ...container }) => container),
    };
  });
}

export const dayPlansSchema = zod.array(
  zod.strictObject({
    day: zod.iso.date(),
    plan: planSchema
      .extend({
        planned_items: zod.array(
          plannedItemSchema.extend({ proposal: zod.boolean() }),
        ),
      })
      .nullable(),
  }),
);

/** A day before today has no plan to read. */
export function weekDayPlans(
  context: OperationContext,
  days: { day: string }[],
  today: string,
) {
  const { database, config } = context;
  const person = operationPerson(context);
  const now = context.clock.now();
  return days.map(({ day }) => {
    const plan =
      day < today ? null : readDayPlan(database, person, now, config, day);
    return {
      day,
      plan: plan && {
        ...plan,
        planned_items: plan.template
          ? readWeekPlannedItems(database, {
              user_id: person.id,
              day,
              template_id: plan.template.id,
            })
          : [],
      },
    };
  });
}

/** Every submit writes it and nothing clears it, so it survives approval, Change and later writes. */
function submittedRevision(database: Database, userId: number, start: string) {
  const found = findWeek(database, userId, start);
  if (!found) throw new Error("Plan week is missing");
  return found.submitted_revision;
}

async function pantryPart(context: OperationContext) {
  try {
    const body = await run<{ state: string }>(
      pantrySuggestionContext,
      {},
      context,
    );
    return body.state === "ready" ? ready(body) : unavailable(body.state);
  } catch (caught) {
    return unavailableFrom(caught);
  }
}

async function shoppingPart(context: OperationContext, userId: number) {
  try {
    if (!context.shopping)
      throw new OperationError(
        503,
        context.config.grocy ? "pantry_unavailable" : "pantry_disabled",
      );
    const result = await context.shopping.readContext(userId);
    return result.state === "ready"
      ? ready({ stock_as_of: result.stock_as_of, items: result.items })
      : unavailable(result.reason);
  } catch (caught) {
    return unavailableFrom(caught);
  }
}

async function restaurantPart(context: OperationContext) {
  const body = await run<{ catalog_empty: boolean; picks: unknown[] }>(
    listRestaurantPicks,
    { limit: pickCount },
    context,
  );
  return body.catalog_empty
    ? unavailable("no_restaurant_items")
    : ready(body.picks);
}

export const readWeekContext = defineOperation({
  name: "read_week_context",
  description:
    "Everything needed to build or repair a plan week in one read: plan settings, limits and payers; the week with its state, revision, change note and submitted_revision (the revision it was last submitted at, null if never); each day's day type, slots with shares and budgets, and planned items with IDs and revisions including proposals for food that is not bought or not cooked yet (days before today read null); rotation recipes with per-container nutrition; the week's batches with stored inputs in household measures and their containers; order intents; placed grocery orders for the prep day with their claimed cart items and whether any lines were unmatched; meals on hand; the pantry suggestion context; Grocy's shopping list with products below their minimum (item id is null for those; nothing is added to Grocy); and a short restaurant picks list. Pantry, shopping and restaurant parts say unavailable with a reason instead of reading empty. Without a week start it reads next week when it exists, otherwise the week containing today.",
  method: "GET",
  path: "/api/plan/week-context/:week_start?",
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  input: zod.strictObject({ week_start: zod.iso.date().optional() }),
  output: zod.strictObject({
    today: zod.iso.date(),
    settings: field(readSettings, "settings"),
    limits: field(readSettings, "limits"),
    payers: field(readSettings, "payers"),
    week: weekSchema
      .extend({ submitted_revision: zod.number().int().nullable() })
      .nullable(),
    day_plans: dayPlansSchema,
    recipes: field(listRecipes, "recipes"),
    batches: zod.array(batchSchema),
    order_intents: field(readIntents, "intents"),
    placed_grocery_orders: zod.array(
      zod.strictObject({
        order_intent_id: identifier,
        day: zod.iso.date(),
        has_unmatched_lines: zod.boolean(),
        items: zod.array(
          zod.strictObject({ name: zod.string(), quantity: zod.string() }),
        ),
      }),
    ),
    meals_on_hand: field(listMeals, "meals"),
    pantry: available(pantrySuggestionContext.output),
    shopping: available(shoppingContext),
    restaurant_picks: available(field(listRestaurantPicks, "picks")),
  }),
  async handler(input, context) {
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    const settings = await run<Record<string, unknown>>(
      readSettings,
      {},
      context,
    );
    const { week } = await run<{
      week: { start_day: string; days: { day: string }[] } | null;
    }>(readWeek, { week_start: input.week_start }, context);
    const intents = week
      ? await run<{ intents: unknown[] }>(
          readIntents,
          { week_start: week.start_day },
          context,
        )
      : { intents: [] };
    return {
      status: 200,
      body: {
        today,
        settings: settings.settings,
        limits: settings.limits,
        payers: settings.payers,
        week: week && {
          ...week,
          submitted_revision: submittedRevision(
            context.database,
            person.id,
            week.start_day,
          ),
        },
        day_plans: weekDayPlans(context, week?.days ?? [], today),
        recipes: (await run<{ recipes: unknown[] }>(listRecipes, {}, context))
          .recipes,
        batches: week
          ? weekBatches(context.database, person, week.start_day)
          : [],
        order_intents: intents.intents,
        placed_grocery_orders: week
          ? placedGroceryOrders(context.database, person.id, week.start_day)
          : [],
        meals_on_hand: (await run<{ meals: unknown[] }>(listMeals, {}, context))
          .meals,
        pantry: await pantryPart(context),
        shopping: await shoppingPart(context, person.id),
        restaurant_picks: await restaurantPart(context),
      },
    };
  },
});
