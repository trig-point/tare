import {
  type CheckDay,
  type CheckItem,
  type CheckSlot,
  checkReasons,
  checkWeek,
} from "@tare/nutrition";
import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { mealNutritionState } from "../meal-nutrition/index.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { listPlannedItems } from "../queries/list-planned-items.ts";
import { selectOrder } from "../queries/orders/select-order.ts";
import { selectOrderMeal } from "../queries/orders/select-order-meal.ts";
import { listOrderIntents } from "../queries/plan-orders/list-order-intents.ts";
import { listOrderLines } from "../queries/plan-orders/list-order-lines.ts";
import { selectLunchCreditIntent } from "../queries/plan-orders/select-lunch-credit-intent.ts";
import { selectLunchOrderNutrition } from "../queries/plan-orders/select-lunch-order-nutrition.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import {
  checkOrders,
  dayReasons,
  type OrderCheckIntent,
  type OrderCheckLine,
  withLunchReasons,
} from "./order-checks.ts";
import { windowInstants } from "./order-window.ts";
import { selectedTemplate } from "./reader.ts";
import { entrySlot } from "./slots.ts";
import {
  budgetUses,
  currentPlanSettings,
  defaultWeekStart,
  findWeek,
  nextPrepDay,
  openWeeks,
  personToday,
  readPlanLimits,
  storedPlanSettings,
  weekStates,
} from "./weeks.ts";

type PlannedRow = ReturnType<typeof listPlannedItems>[number];
const date = zod.iso.date();
const totalsSchema = zod.strictObject({
  kcal: zod.number(),
  protein_g: zod.number(),
});

function foodItem(
  database: Database,
  userId: number,
  foodId: number,
  servings: number,
): CheckItem {
  const food = selectFood(database, { user_id: userId, id: foodId });
  if (!food) throw new Error("Planned food is missing");
  return {
    kcal: food.kcal === null ? null : food.kcal * servings,
    protein_g: food.protein_g === null ? null : food.protein_g * servings,
  };
}

function plannedItem(
  database: Database,
  userId: number,
  row: PlannedRow,
): CheckItem {
  if (row.order_meal_id === null)
    return foodItem(database, userId, row.food_id as number, row.servings ?? 1);
  const meal = selectOrderMeal(database, {
    user_id: userId,
    id: row.order_meal_id,
  });
  const order =
    meal && selectOrder(database, { user_id: userId, id: meal.order_id });
  if (!meal || !order) throw new Error("Planned meal is missing");
  const state = mealNutritionState(database, userId, {
    service: order.service,
    name: meal.name,
    chef: meal.chef,
  });
  return state.status === "known"
    ? foodItem(database, userId, state.food_id, 1)
    : { kcal: null, protein_g: null };
}

/** The live lunch intent, else the newest placed one, credits its cart's item only when kcal and protein are both known. */
function lunchOrderTotals(
  database: Database,
  userId: number,
  day: string,
): CheckDay["lunch_order"] {
  const intent = selectLunchCreditIntent(database, { user_id: userId, day });
  if (!intent) return undefined;
  const [item] = selectLunchOrderNutrition(database, {
    user_id: userId,
    intent_id: intent.id,
  });
  return item && item.kcal !== null && item.protein_g !== null
    ? { kcal: item.kcal, protein_g: item.protein_g }
    : undefined;
}

function gatherDay(
  database: Database,
  person: Person,
  now: Date,
  today: string,
  row: { day: string; free: number; budget_use: string },
): CheckDay {
  const base = {
    day: row.day,
    free: row.free === 1,
    budget_use: row.budget_use as CheckDay["budget_use"],
  };
  if (row.day < today || base.free) return { ...base, slots: [] };
  const plan = selectedTemplate(database, person, row.day, now);
  if (!plan.template) return { ...base, slots: [] };
  const templateId = plan.template.id;
  const planned = listPlannedItems(database, {
    user_id: person.id,
    day: row.day,
    template_id: templateId,
  }).filter((item) => item.state === "planned");
  // Intake exists only for today; a later day has none to count.
  const entries =
    row.day === today
      ? selectLedgerEntries(database, { user_id: person.id, day: row.day })
      : [];
  const slots: CheckSlot[] = plan.slots.map((slot) => ({
    share_bp: slot.share_bp,
    is_lunch: slot.name.trim().toLowerCase() === "lunch",
    planned: planned
      .filter((item) => item.position === slot.position)
      .map((item) => plannedItem(database, person.id, item)),
    logged: entries
      .filter((entry) => entrySlot(plan.slots, entry, person) === slot)
      .map((entry) => ({ kcal: entry.kcal, protein_g: entry.protein_g })),
  }));
  const lunchOrder =
    base.budget_use === "lunch"
      ? lunchOrderTotals(database, person.id, row.day)
      : undefined;
  return { ...base, slots, ...(lunchOrder ? { lunch_order: lunchOrder } : {}) };
}

type CheckConfig = Parameters<typeof readPlanLimits>[3];

/** Null when the stored window no longer maps to instants (for example, after the day start moved inside it); a check never throws on stored data. */
function windowStartMs(
  person: Person,
  row: { day: string; start_minute: number; end_minute: number },
): number | null {
  try {
    return windowInstants(
      person,
      row.day,
      row.start_minute,
      row.end_minute,
    ).start.getTime();
  } catch {
    return null;
  }
}

function orderCheckIntents(
  database: Database,
  person: Person,
  weekId: number,
  today: string,
): OrderCheckIntent[] {
  const lines = listOrderLines(database, {
    user_id: person.id,
    week_id: weekId,
  });
  return listOrderIntents(database, {
    user_id: person.id,
    week_id: weekId,
  }).map((row) => ({
    id: row.id,
    day: row.day,
    purpose: row.purpose as OrderCheckIntent["purpose"],
    state: row.state,
    cancelled_at_ms:
      row.cancelled_at === null ? null : Date.parse(row.cancelled_at),
    window_start_ms:
      row.purpose === "lunch" && row.state === "cancelled" && row.day === today
        ? windowStartMs(person, row)
        : null,
    lines: lines
      .filter((line) => line.intent_id === row.id)
      .map((line) => ({
        position: line.position,
        name: line.name,
        freshness: line.freshness as OrderCheckLine["freshness"],
        keep_days: line.keep_days,
        freeze_on_arrival: line.freeze_on_arrival === 1,
      })),
  }));
}

/**
 * Runs the week checker and the order checks over one week and returns the limits it
 * used. It opens no transaction, so a caller already inside a write can call it.
 */
export function checkWeekAndOrders(
  database: Database,
  person: Person,
  now: Date,
  config: CheckConfig,
  week: { id: number },
) {
  const today = personToday(person, now);
  const limits = readPlanLimits(
    database,
    person,
    now,
    config,
    currentPlanSettings(database, person.id, today),
  );
  if (limits.protein_floor_g === null || limits.kcal_ceiling === null)
    throw new OperationError(409, "limits_unavailable");
  const used = {
    protein_floor_g: limits.protein_floor_g,
    kcal_ceiling: limits.kcal_ceiling,
  };
  const rows = listPlanWeekDays(database, {
    user_id: person.id,
    week_id: week.id,
  });
  const nutrition = checkWeek(
    rows.map((row) => gatherDay(database, person, now, today, row)),
    used,
    today,
  );
  const settings = storedPlanSettings(database, person.id);
  const open = openWeeks(database, person.id, today);
  const prepDayFor = (orderDay: string) => {
    const prepDay =
      open.find((candidate) => candidate.start_day > orderDay)?.start_day ??
      nextPrepDay(settings, open, orderDay);
    if (prepDay === null) throw new Error("No prep day follows the order day");
    return prepDay;
  };
  const { lunch_missing, orders } = checkOrders({
    today,
    days: rows.map((row) => ({
      day: row.day,
      free: row.free === 1,
      budget_use: row.budget_use as (typeof budgetUses)[number],
    })),
    intents: orderCheckIntents(database, person, week.id, today),
    prepDayFor,
  });
  const days = withLunchReasons(nutrition, lunch_missing).map(
    (result, index) => ({
      ...result,
      budget_use: (rows[index] as (typeof rows)[number])
        .budget_use as (typeof budgetUses)[number],
    }),
  );
  return {
    today,
    limits: used,
    days,
    orders,
    pass: days.every((day) => day.status !== "fail") && orders.length === 0,
  };
}

/** One day's nutrition check against given limits; the order checks stay out of it. Opens no transaction. */
export function checkDay(
  database: Database,
  person: Person,
  now: Date,
  limits: { protein_floor_g: number; kcal_ceiling: number },
  row: { day: string; free: number; budget_use: string },
) {
  const today = personToday(person, now);
  return checkWeek(
    [gatherDay(database, person, now, today, row)],
    limits,
    today,
  )[0];
}

/** The check_week body, shared with submit_week, which returns it on both outcomes. */
export const checkWeekShape = {
  week_start: date,
  revision: zod.number().int(),
  today: date,
  limits: zod.strictObject({
    protein_floor_g: zod.number(),
    kcal_ceiling: zod.number(),
  }),
  days: zod.array(
    zod.strictObject({
      day: date,
      status: zod.enum(["not_judged", "free", "pass", "fail"]),
      budget_use: zod.enum(budgetUses),
      totals: totalsSchema.nullable(),
      alternate_totals: totalsSchema.nullable(),
      reasons: zod.array(zod.enum([...checkReasons, ...dayReasons])),
      lunch_estimated: zod.boolean(),
    }),
  ),
  orders: zod.array(
    zod.strictObject({
      reason: zod.literal("order_too_early"),
      intent_id: zod.number().int(),
      day: date,
      position: zod.number().int(),
      name: zod.string(),
      prep_day: date,
    }),
  ),
  pass: zod.boolean(),
  week_state: zod.enum(weekStates),
};

export const checkWeekOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  method: "GET",
  name: "check_week",
  path: "/api/plan/week-check/:week_start?",
  description:
    "Check a plan week's planned nutrition per day against the limits, and its order intents. Days before today are not_judged and free days are skipped. A lunch day counts its lunch slot (the template slot named \"lunch\", any case) at its ordered restaurant item's known kcal and protein when the lunch order's current cart has one, else at the slot's share and reports lunch_estimated; a toss-up day must pass with its planned lunch and with the lunch at its share (alternate_totals). On today, a slot with logged intake counts only that intake. Totals count known nutrition only. A lunch day that is not free and has no lunch intent that is not cancelled fails with lunch_order_missing. orders lists each fresh grocery line, on a day from today on, that would spoil before the prep day it feeds (order_too_early, line position from 1). pass is true when no day fails and orders is empty. Never changes the plan. Without week_start it checks next week when it exists, otherwise the week containing today.",
  input: zod.strictObject({ week_start: date.optional() }),
  output: zod.strictObject(checkWeekShape),
  handler(input, context) {
    const { database } = context;
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    const start =
      input.week_start ?? defaultWeekStart(database, person.id, today);
    const week = start === null ? null : findWeek(database, person.id, start);
    if (!week) throw new OperationError(404, "not_found");
    const result = checkWeekAndOrders(
      database,
      person,
      now,
      context.config,
      week,
    );
    return {
      status: 200,
      body: {
        week_start: week.start_day,
        revision: week.revision,
        week_state: week.state as (typeof weekStates)[number],
        ...result,
      },
    };
  },
});
