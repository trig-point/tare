import type { Database } from "better-sqlite3";
import type { z as zod } from "zod";
import { writeTransaction } from "../db.ts";
import { resolveGrocyOwner } from "../grocy/config.ts";
import { foodChoiceEatingOut } from "../logging/eating-out.ts";
import { mealNutritionState } from "../meal-nutrition/index.ts";
import {
  isPersonCredential,
  type OperationContext,
  OperationError,
  type OperationResult,
  operationPerson,
} from "../operations/registry.ts";
import { isContainerFood } from "../prep/container-food.ts";
import {
  itemContainer,
  linkContainerToItem,
  unlinkItemContainer,
} from "../prep/containers.ts";
import {
  type InsertPlannedItemResult,
  insertPlannedItem,
} from "../queries/insert-planned-item.ts";
import { listOpenMealPlans } from "../queries/list-open-meal-plans.ts";
import { listPlannedItems } from "../queries/list-planned-items.ts";
import { selectOrder } from "../queries/orders/select-order.ts";
import { selectOrderMeal } from "../queries/orders/select-order-meal.ts";
import { listOpenDayContainers } from "../queries/prep/list-open-day-containers.ts";
import { selectPrepBatchByFood } from "../queries/prep/select-prep-batch-by-food.ts";
import { selectPrepBatchPrep } from "../queries/prep/select-prep-batch-prep.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectPlannedSlot } from "../queries/select-planned-slot.ts";
import { updatePlannedItem } from "../queries/update-planned-item.ts";
import { resolvePlanDay } from "./future-days.ts";
import { selectedTemplate } from "./reader.ts";
import { plannedItemSchema, type planSlotInput } from "./schema.ts";
import { advanceWeekRevision } from "./weeks.ts";

function ownedMeal(database: Database, user_id: number, id: number) {
  const meal = selectOrderMeal(database, { user_id, id });
  if (!meal) throw new OperationError(404, "meal_not_found");
  const order = selectOrder(database, { user_id, id: meal.order_id });
  if (!order) throw new Error("Meal order is missing");
  return { meal, order };
}

function itemView(database: Database, row: InsertPlannedItemResult) {
  let reference: zod.infer<typeof plannedItemSchema>["reference"];
  let status: zod.infer<typeof plannedItemSchema>["nutrition"]["status"];
  if (row.order_meal_id !== null) {
    const { meal, order } = ownedMeal(database, row.user_id, row.order_meal_id);
    reference = { kind: "meal", id: meal.id, name: meal.name };
    status = mealNutritionState(database, row.user_id, {
      service: order.service,
      name: meal.name,
      chef: meal.chef,
    }).status;
  } else {
    if (row.food_id === null) throw new Error("Planned item has no reference");
    const food = selectFood(database, {
      user_id: row.user_id,
      id: row.food_id,
    });
    if (!food) throw new Error("Planned food is missing");
    reference = { kind: "food", id: food.id, name: food.name };
    status = "known";
  }
  return plannedItemSchema.parse({
    id: row.id,
    revision: row.revision,
    state: row.state,
    template_id: row.template_id,
    position: row.position,
    reference,
    servings: row.servings,
    purchase: row.purchase,
    nutrition: { status },
  });
}

function proposalIds(database: Database, user_id: number, day: string) {
  return new Set(
    listOpenDayContainers(database, { user_id, day })
      .filter(({ state }) => state === "planned_prep")
      .map(({ item_id }) => item_id),
  );
}

type PlannedItemKey = Parameters<typeof listPlannedItems>[1];

export function listDayPlannedItems(database: Database, key: PlannedItemKey) {
  const proposals = proposalIds(database, key.user_id, key.day);
  return listPlannedItems(database, key).filter(
    ({ id, state, food_id, purchase }) => {
      if (purchase === "to_buy" || proposals.has(id)) return false;
      if (state !== "skipped" || food_id === null) return true;
      const { user_id } = key;
      const batch = selectPrepBatchByFood(database, { user_id, food_id });
      return (
        batch === null ||
        selectPrepBatchPrep(database, { user_id, batch_id: batch.id }).length >
          0
      );
    },
  );
}

function readItem(database: Database, row: InsertPlannedItemResult) {
  return plannedItemSchema.parse({
    ...itemView(database, row),
    ...foodChoiceEatingOut(
      database,
      row.user_id,
      row.food_id,
      null,
      row.order_meal_id !== null,
    ),
  });
}

export function readPlannedItems(
  database: Database,
  user_id: number,
  day: string,
  template_id: number,
) {
  return listDayPlannedItems(database, { user_id, day, template_id }).map(
    (row) => readItem(database, row),
  );
}

export function readWeekPlannedItems(database: Database, key: PlannedItemKey) {
  const proposals = proposalIds(database, key.user_id, key.day);
  return listPlannedItems(database, key).map((row) => ({
    ...readItem(database, row),
    proposal:
      row.state === "planned" &&
      (row.purchase === "to_buy" || proposals.has(row.id)),
  }));
}

export function planSlot(
  input: zod.infer<typeof planSlotInput>,
  context: OperationContext,
): OperationResult {
  return writeTransaction(context.database, (scope) => {
    const { database } = context;
    const person = operationPerson(context);
    const instant = context.clock.now();
    const now = instant.toISOString();
    const { day, today, week } = resolvePlanDay(
      database,
      person,
      instant,
      input.day,
    );
    const { needs_buying } = input;
    let containerFood = false;
    if (input.food_id !== undefined) {
      const food = selectFood(database, {
        user_id: person.id,
        id: input.food_id,
      });
      if (!food) throw new OperationError(404, "food_not_found");
      containerFood = isContainerFood(database, person.id, food.id);
      if (containerFood && needs_buying !== undefined)
        throw new OperationError(400, "needs_buying_not_allowed");
      if (!containerFood && needs_buying === undefined)
        throw new OperationError(400, "needs_buying_required");
      if (needs_buying && !week)
        throw new OperationError(409, "purchase_requires_week");
    } else if (needs_buying !== undefined) {
      throw new OperationError(400, "needs_buying_not_allowed");
    }
    if (input.day !== undefined && week) {
      if (input.week_revision === undefined)
        throw new OperationError(400, "week_revision_required");
      if (week.revision !== input.week_revision)
        throw new OperationError(409, "stale_revision");
    }
    const plan = selectedTemplate(database, person, day, instant);
    if (!plan.template) throw new OperationError(409, "no_day_type");
    if (!plan.slots.some((slot) => slot.position === input.position))
      throw new OperationError(400, "slot_not_found");
    let mealQuantity = 0;
    if (input.meal_id !== undefined) {
      const { meal, order } = ownedMeal(database, person.id, input.meal_id);
      mealQuantity = meal.quantity;
      if (meal.quantity < 1) throw new OperationError(409, "meal_out_of_stock");
      // A meal that arrives by the planned day can be planned for it.
      if (order.delivered_at === null && day < order.delivery_date)
        throw new OperationError(409, "meal_not_due");
    } else {
      // The owner's food cannot be checked against the pantry without its service.
      const { grocy } = context.config;
      if (
        grocy &&
        !context.pantry &&
        resolveGrocyOwner(database, grocy) === person.id
      )
        throw new OperationError(503, "pantry_unavailable");
    }
    const key = {
      user_id: person.id,
      day,
      template_id: plan.template.id,
      position: input.position,
    };
    const current = selectPlannedSlot(database, key);
    const sameFood =
      needs_buying !== undefined && current?.food_id === input.food_id;
    const purchase =
      sameFood && current?.purchase === "bought"
        ? "bought"
        : needs_buying
          ? "to_buy"
          : null;
    const values = {
      purchase,
      order_meal_id: input.meal_id ?? null,
      food_id: input.food_id ?? null,
      servings: input.food_id === undefined ? null : (input.servings ?? 1),
      updated_at: now,
    };
    const caveat = (revision: number | null) => {
      const week_revision =
        revision === null ? {} : { week_revision: revision };
      if (values.food_id === null || values.servings === null)
        return week_revision;
      const pantry = context.pantry?.foodAvailability(
        person.id,
        values.food_id,
        values.servings,
        instant,
      );
      return pantry ? { ...week_revision, pantry } : week_revision;
    };
    if (
      input.item_id === undefined
        ? current !== null
        : current?.id !== input.item_id || current.revision !== input.revision
    )
      throw new OperationError(409, "stale_revision");
    if (
      sameFood &&
      current?.purchase === "to_buy" &&
      !needs_buying &&
      !isPersonCredential(context)
    )
      throw new OperationError(403, "person_only");
    if (containerFood && values.servings !== 1)
      throw new OperationError(400, "container_servings");
    if (
      current &&
      current.order_meal_id === values.order_meal_id &&
      current.food_id === values.food_id &&
      current.servings === values.servings &&
      current.purchase === values.purchase
    ) {
      if (containerFood && !itemContainer(scope, person.id, current.id))
        throw new Error("Planned container item has no container");
      return {
        status: 200,
        body: {
          item: itemView(database, current),
          ...caveat(week?.revision ?? null),
        },
      };
    }
    // Rows that can no longer be acted on do not count: past days, detached rows, and rows under a template their day no longer selects.
    if (
      values.order_meal_id !== null &&
      listOpenMealPlans(database, {
        user_id: person.id,
        order_meal_id: values.order_meal_id,
        today,
      }).filter(
        (row) =>
          selectedTemplate(database, person, row.day, instant).template?.id ===
          row.template_id,
      ).length >= mealQuantity
    )
      throw new OperationError(409, "meal_fully_planned");
    if (current) unlinkItemContainer(scope, person.id, current.id);
    const row = current
      ? updatePlannedItem(database, values, {
          ...key,
          id: current.id,
          revision: current.revision,
        })[0]
      : insertPlannedItem(database, { ...key, ...values, created_at: now });
    if (!row) {
      if (current) throw new OperationError(409, "stale_revision");
      throw new Error("Planned item insert returned no row");
    }
    if (containerFood)
      linkContainerToItem(scope, person, instant, {
        foodId: values.food_id as number,
        itemId: row.id,
        day,
      });
    const revision =
      advanceWeekRevision(database, person.id, day, instant)?.revision ?? null;
    return {
      status: current ? 200 : 201,
      body: { item: itemView(database, row), ...caveat(revision) },
    };
  });
}
