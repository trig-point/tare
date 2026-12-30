import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { scopeDatabase, type WriteScope } from "../db.ts";
import { localDay } from "../logging/day.ts";
import { intakeRead } from "../logging/eating-out.ts";
import { type IntakeInput, insertIntake } from "../logging/intake.ts";
import { intakeReadRow, intakeRow } from "../logging/schemas.ts";
import { mealNutritionState } from "../meal-nutrition/index.ts";
import { OperationError } from "../operations/registry.ts";
import type { PantryStock, StockOutcome } from "../pantry/requests.ts";
import { retainedStock, stockResult, stockView } from "../pantry/stock-view.ts";
import {
  itemContainer,
  markContainerAte,
  unlinkItemContainer,
} from "../prep/containers.ts";
import { markPlannedItem } from "../queries/mark-planned-item.ts";
import { consumeOrderMeal } from "../queries/orders/consume-order-meal.ts";
import { deleteMealAction } from "../queries/orders/delete-meal-action.ts";
import { insertMealAction } from "../queries/orders/insert-meal-action.ts";
import { returnOrderMeal } from "../queries/orders/return-order-meal.ts";
import { selectMealAction } from "../queries/orders/select-meal-action.ts";
import { selectMealActionByEntry } from "../queries/orders/select-meal-action-by-entry.ts";
import { selectOrder } from "../queries/orders/select-order.ts";
import { selectOrderMeal } from "../queries/orders/select-order-meal.ts";
import { listReservedEntries } from "../queries/prep/list-reserved-entries.ts";
import { selectIntakeByClient } from "../queries/select-intake-by-client.ts";
import { selectIntakeEntry } from "../queries/select-intake-entry.ts";
import { selectPlannedItem } from "../queries/select-planned-item.ts";
import { isDue } from "./index.ts";

/** The share of one meal eaten; replaces the share the action stands for. */
const portion = zod.number().positive().max(1).optional();
export const eatMealInput = zod.strictObject({
  portion,
  meal_id: zod.number().int().positive(),
  revision: zod.number().int().positive(),
  action: zod.enum(["ate", "ate_three_quarters"]),
  mutation_id: zod.string().trim().min(1).max(100),
});
export const linkMealEntryInput = zod.strictObject({
  entry_id: zod.number().int().positive(),
  meal_id: eatMealInput.shape.meal_id,
  revision: eatMealInput.shape.revision,
});
const mealResult = zod.strictObject({
  id: zod.number().int().positive(),
  quantity: zod.number().int().nonnegative(),
  revision: zod.number().int().positive(),
});
const eatMealReceipt = zod.strictObject({
  entry: intakeRow,
  meal: mealResult,
  stock: stockResult.optional(),
});
const plannedItemActionBase = zod.strictObject({
  item_id: zod.number().int().positive(),
  revision: eatMealInput.shape.revision,
  action: zod.enum(["ate", "ate_three_quarters", "skip"]),
  mutation_id: eatMealInput.shape.mutation_id,
});
export const plannedItemActionInput = plannedItemActionBase.extend({
  eating_out: zod.boolean().optional(),
  portion,
});
export const planPressPayload = plannedItemActionBase.omit({
  mutation_id: true,
});
const plannedItemActionReceipt = zod.strictObject({
  item: zod.strictObject({
    id: zod.number().int().positive(),
    revision: zod.number().int().positive(),
    state: zod.enum(["eaten", "skipped"]),
  }),
  entry: intakeRow.nullable(),
  meal: mealResult.nullable(),
  stock: stockResult.optional(),
});

export const eatMealOutput = eatMealReceipt.extend({ entry: intakeReadRow });
export const plannedItemActionOutput = plannedItemActionReceipt.extend({
  entry: intakeReadRow.nullable(),
});

export function eatOrderMeal(
  scope: WriteScope,
  person: Person,
  input: zod.infer<typeof eatMealInput>,
  now: string,
): zod.infer<typeof eatMealOutput> {
  return eatMealOutput.parse(
    readMealAction(scope, applyMealAction(scope, person, input, now, null)),
  );
}

export function actOnPlannedItem(
  scope: WriteScope,
  person: Person,
  input: zod.infer<typeof plannedItemActionInput>,
  now: string,
  stock: PantryStock,
): zod.infer<typeof plannedItemActionOutput> {
  return plannedItemActionOutput.parse(
    readMealAction(scope, applyMealAction(scope, person, input, now, stock)),
  );
}

/** Counts an entry that is already logged as one eaten meal, leaving the entry as it is. */
export function linkMealEntry(
  scope: WriteScope,
  person: Person,
  input: zod.infer<typeof linkMealEntryInput>,
  now: string,
): zod.infer<typeof eatMealOutput> {
  const database = scopeDatabase(scope);
  const entry = selectIntakeEntry(database, {
    user_id: person.id,
    id: input.entry_id,
  });
  if (!entry) throw new OperationError(404, "not_found");
  const meal = selectOrderMeal(database, {
    user_id: person.id,
    id: input.meal_id,
  });
  if (!meal) throw new OperationError(404, "meal_not_found");
  const receipt = selectMealAction(database, {
    user_id: person.id,
    mutation_id: entry.client_id,
  });
  if (receipt) {
    // Decided before parsing: a planned item's receipt has another shape.
    if (
      receipt.intake_entry_id !== entry.id ||
      receipt.planned_item_id !== null ||
      receipt.order_meal_id !== meal.id
    )
      throw new OperationError(409, "entry_already_linked");
    const saved = eatMealReceipt.parse(JSON.parse(receipt.result));
    return eatMealOutput.parse(readMealAction(scope, saved));
  }
  const reserved = listReservedEntries(database, {
    user_id: person.id,
    day: entry.day,
  });
  if (reserved.some(({ client_id }) => client_id === entry.client_id))
    throw new OperationError(409, "entry_already_linked");
  // The receipt is keyed by the client id, which log_food does not limit.
  if (!eatMealInput.shape.mutation_id.safeParse(entry.client_id).success)
    throw new OperationError(409, "entry_client_id_too_long");
  if (meal.revision !== input.revision)
    throw new OperationError(409, "stale_revision");
  if (meal.quantity < 1) throw new OperationError(409, "meal_out_of_stock");
  const order = selectOrder(database, {
    user_id: person.id,
    id: meal.order_id,
  });
  if (!order) throw new Error("Meal order is missing");
  if (!isDue(order, person, now)) throw new OperationError(409, "meal_not_due");
  const result = eatMealReceipt.parse({
    entry,
    meal: consumeMeal(database, person, meal, now),
  });
  const inserted = insertMealAction(database, {
    user_id: person.id,
    mutation_id: entry.client_id,
    order_meal_id: meal.id,
    planned_item_id: null,
    action: "ate",
    intake_entry_id: entry.id,
    result: JSON.stringify(result),
    created_at: now,
  });
  if (inserted.changes !== 1) throw new Error("Meal action insert failed");
  return eatMealOutput.parse(readMealAction(scope, result));
}

function consumeMeal(
  database: ReturnType<typeof scopeDatabase>,
  person: Person,
  meal: { id: number; revision: number },
  now: string,
) {
  const changed = consumeOrderMeal(
    database,
    { updated_at: now },
    { user_id: person.id, id: meal.id, revision: meal.revision },
  );
  if (changed.length !== 1) throw new Error("Meal update returned no row");
  return mealResult.parse(changed[0]);
}

function readMealAction<
  Result extends { entry: zod.infer<typeof intakeRow> | null },
>(scope: WriteScope, result: Result) {
  return {
    ...result,
    entry: result.entry && intakeRead(scopeDatabase(scope), result.entry),
  };
}

function applyMealAction(
  scope: WriteScope,
  person: Person,
  input:
    | zod.infer<typeof eatMealInput>
    | zod.infer<typeof plannedItemActionInput>,
  now: string,
  stock: PantryStock | null,
) {
  const database = scopeDatabase(scope);
  const planned = "item_id" in input;
  const eatingOut = planned ? input.eating_out : undefined;
  if (input.action === "skip" && eatingOut !== undefined)
    throw new OperationError(400, "invalid_request");
  if (input.action === "skip" && input.portion !== undefined)
    throw new OperationError(400, "invalid_request");
  const share = input.portion ?? (input.action === "ate" ? 1 : 0.75);
  const receipt = selectMealAction(database, {
    user_id: person.id,
    mutation_id: input.mutation_id,
  });
  if (receipt) {
    if (
      receipt.action !== input.action ||
      (planned
        ? receipt.planned_item_id !== input.item_id
        : receipt.planned_item_id !== null ||
          receipt.order_meal_id !== input.meal_id)
    )
      throw new OperationError(409, "mutation_conflict");
    const saved = (planned ? plannedItemActionReceipt : eatMealReceipt).parse(
      JSON.parse(receipt.result),
    );
    // A meal entry's servings are the share eaten; other food only ever took the action's.
    if (
      receipt.order_meal_id === null
        ? input.portion !== undefined
        : saved.entry?.servings !== share
    )
      throw new OperationError(409, "mutation_conflict");
    return { ...saved, stock: replayStock(scope, person, receipt, stock) };
  }
  const item = planned
    ? selectPlannedItem(database, { user_id: person.id, id: input.item_id })
    : null;
  if (planned) {
    if (!item) throw new OperationError(404, "planned_item_not_found");
    if (item.revision !== input.revision || item.state !== "planned")
      throw new OperationError(409, "stale_revision");
    if (item.day !== localDay(now, person.timezone, person.day_start_hour))
      throw new OperationError(409, "planned_item_not_today");
  }
  let entry: ReturnType<typeof insertIntake>["entry"] | null = null;
  let consumed: zod.infer<typeof mealResult> | null = null;
  let mealId: number | null = null;
  let outcome: StockOutcome | null = null;
  const container = item ? itemContainer(scope, person.id, item.id) : null;
  if (input.action !== "skip") {
    mealId = planned ? (item?.order_meal_id ?? null) : input.meal_id;
    const meal =
      mealId === null
        ? null
        : selectOrderMeal(database, { user_id: person.id, id: mealId });
    if (mealId !== null && !meal)
      throw new OperationError(404, "meal_not_found");
    if (!planned && meal?.revision !== input.revision)
      throw new OperationError(409, "stale_revision");
    if (!meal && input.portion !== undefined)
      throw new OperationError(400, "invalid_request");
    let foodId = item?.food_id ?? null;
    if (meal) {
      if (meal.quantity < 1) throw new OperationError(409, "meal_out_of_stock");
      const order = selectOrder(database, {
        user_id: person.id,
        id: meal.order_id,
      });
      if (!order) throw new Error("Meal order is missing");
      if (!isDue(order, person, now))
        throw new OperationError(409, "meal_not_due");
      const nutrition = mealNutritionState(database, person.id, {
        service: order.service,
        name: meal.name,
        chef: meal.chef,
      });
      if (nutrition.status === "pending")
        throw new OperationError(409, "meal_nutrition_pending");
      if (nutrition.status === "unknown")
        throw new OperationError(409, "meal_nutrition_missing");
      foodId = nutrition.food_id;
    }
    if (
      selectIntakeByClient(database, {
        user_id: person.id,
        client_id: input.mutation_id,
      })
    )
      throw new OperationError(409, "mutation_conflict");
    if (item && (item.template_id === null || item.position === null))
      throw new OperationError(400, "slot_not_found");
    if (item?.purchase === "to_buy")
      throw new OperationError(409, "food_not_bought");
    if (container?.state === "planned_prep")
      throw new OperationError(409, "container_not_prepped", {}, [
        `batch:${container.batch_id}`,
      ]);
    if (foodId === null) throw new Error("Meal action has no food");
    const intake: IntakeInput = {
      client_id: input.mutation_id,
      eating_out: eatingOut,
      orderMeal: meal !== null,
      reference: { kind: "food", id: foodId },
      servings: (meal ? 1 : (item?.servings ?? 1)) * share,
      claim: {},
      ...(item
        ? {
            slot: {
              template_id: item.template_id as number,
              position: item.position as number,
            },
          }
        : {}),
    };
    const clock = { now: () => new Date(now) };
    // Order meals draw on Tare's own order stock, never the pantry.
    if (meal || container || !stock)
      entry = insertIntake(scope, person, intake, clock, "suppress").entry;
    else {
      const written = insertIntake(scope, person, intake, clock, stock);
      entry = written.entry;
      outcome = written.stock;
    }
    if (meal) consumed = consumeMeal(database, person, meal, now);
  }
  const marked = item
    ? markPlannedItem(
        database,
        {
          state: input.action === "skip" ? "skipped" : "eaten",
          updated_at: now,
        },
        { user_id: person.id, id: item.id, revision: input.revision },
      )
    : null;
  if (marked && marked.length !== 1)
    throw new Error("Planned item update returned no row");
  if (item && container) {
    if (input.action === "skip") unlinkItemContainer(scope, person.id, item.id);
    else markContainerAte(scope, person.id, container.id);
  }
  const result = item
    ? plannedItemActionReceipt.parse({
        item: marked?.[0],
        entry,
        meal: consumed,
      })
    : eatMealReceipt.parse({ entry, meal: consumed });
  const inserted = insertMealAction(database, {
    user_id: person.id,
    mutation_id: input.mutation_id,
    order_meal_id: mealId,
    planned_item_id: item?.id ?? null,
    action: input.action,
    intake_entry_id: entry?.id ?? null,
    result: JSON.stringify(result),
    created_at: now,
  });
  if (inserted.changes !== 1) throw new Error("Meal action insert failed");
  return { ...result, stock: stockView(database, outcome) };
}

/** Gives back the one meal a deleted entry consumed and drops its receipt. */
export function returnEatenMeal(
  scope: WriteScope,
  person: Person,
  entry: { id: number; client_id: string },
  now: string,
) {
  const database = scopeDatabase(scope);
  // A reused entry id must also match the receipt's mutation id.
  const receipt = selectMealActionByEntry(database, {
    user_id: person.id,
    intake_entry_id: entry.id,
    mutation_id: entry.client_id,
  });
  if (!receipt || receipt.order_meal_id === null) return;
  const returned = returnOrderMeal(
    database,
    { updated_at: now },
    { user_id: person.id, id: receipt.order_meal_id },
  );
  if (!returned) throw new Error("Meal return updated no row");
  deleteMealAction(database, {
    user_id: person.id,
    mutation_id: receipt.mutation_id,
  });
}

/** Current stock for a stored receipt; only planned grocery food ever had a request. */
function replayStock(
  scope: WriteScope,
  person: Person,
  receipt: NonNullable<ReturnType<typeof selectMealAction>>,
  stock: PantryStock | null,
) {
  const database = scopeDatabase(scope);
  if (
    !stock ||
    receipt.action === "skip" ||
    receipt.order_meal_id !== null ||
    receipt.intake_entry_id === null
  )
    return undefined;
  const live = selectIntakeEntry(database, {
    user_id: person.id,
    id: receipt.intake_entry_id,
  });
  // SQLite can reuse a deleted intake's id, so the client id must match too.
  if (live?.client_id === receipt.mutation_id)
    return stockView(database, stock.record(scope, person.id, live, false));
  return retainedStock(database, person.id, receipt.mutation_id);
}
