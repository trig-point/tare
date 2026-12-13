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
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { selectFood } from "../queries/select-food.ts";
import { selectLedgerEntries } from "../queries/select-ledger-entries.ts";
import { selectedTemplate } from "./reader.ts";
import { entrySlot } from "./slots.ts";
import {
  budgetUses,
  currentPlanSettings,
  defaultWeekStart,
  findWeek,
  personToday,
  readPlanLimits,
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
  return { ...base, slots };
}

export const checkWeekOperation = defineOperation({
  modes: ["access", "fallback"],
  callerClass: "browser_and_agent",
  admin: false,
  method: "GET",
  name: "check_week",
  path: "/api/plan/week-check/:week_start?",
  description:
    "Check a plan week's planned nutrition per day against the limits. Days before today are not_judged and free days are skipped. A lunch day counts its lunch slot (the template slot named \"lunch\", any case) at the slot's share and reports lunch_estimated; a toss-up day must pass with its planned lunch and with the lunch at its share (alternate_totals). On today, a slot with logged intake counts only that intake. Totals count known nutrition only. Never changes the plan. Without week_start it checks next week when it exists, otherwise the week containing today.",
  input: zod.strictObject({ week_start: date.optional() }),
  output: zod.strictObject({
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
        reasons: zod.array(zod.enum(checkReasons)),
        lunch_estimated: zod.boolean(),
      }),
    ),
    week_state: zod.enum(weekStates),
  }),
  handler(input, context) {
    const { database } = context;
    const person = operationPerson(context);
    const now = context.clock.now();
    const today = personToday(person, now);
    const start =
      input.week_start ?? defaultWeekStart(database, person.id, today);
    const week = start === null ? null : findWeek(database, person.id, start);
    if (!week) throw new OperationError(404, "not_found");
    const limits = readPlanLimits(
      database,
      person,
      now,
      context.config,
      currentPlanSettings(database, person.id, today),
    );
    if (limits.protein_floor_g === null || limits.kcal_ceiling === null)
      throw new OperationError(409, "limits_unavailable");
    const rows = listPlanWeekDays(database, {
      user_id: person.id,
      week_id: week.id,
    });
    const results = checkWeek(
      rows.map((row) => gatherDay(database, person, now, today, row)),
      {
        protein_floor_g: limits.protein_floor_g,
        kcal_ceiling: limits.kcal_ceiling,
      },
      today,
    );
    return {
      status: 200,
      body: {
        week_start: week.start_day,
        revision: week.revision,
        week_state: week.state as (typeof weekStates)[number],
        today,
        limits: {
          protein_floor_g: limits.protein_floor_g,
          kcal_ceiling: limits.kcal_ceiling,
        },
        days: results.map((result, index) => ({
          ...result,
          budget_use: (rows[index] as (typeof rows)[number])
            .budget_use as (typeof budgetUses)[number],
        })),
      },
    };
  },
});
