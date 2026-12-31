import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { writeTransaction } from "../db.ts";
import { shiftDay } from "../logging/day.ts";
import {
  defineOperation,
  type OperationContext,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { supersedeLunchQuestions } from "../queries/plan-lunch/supersede-lunch-questions.ts";
import { insertPlanWeek } from "../queries/plan-weeks/insert-plan-week.ts";
import { insertPlanWeekDay } from "../queries/plan-weeks/insert-plan-week-day.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import { listPlanWeeks } from "../queries/plan-weeks/list-plan-weeks.ts";
import { savePlanSettings } from "../queries/plan-weeks/save-plan-settings.ts";
import { setAutoOrder } from "../queries/plan-weeks/set-auto-order.ts";
import { setPlanWeekDay } from "../queries/plan-weeks/set-plan-week-day.ts";
import { cents } from "./clock.ts";
import { reconcileLunchIntent } from "./orders.ts";
import { reconcilePayerCards } from "./payer-cards.ts";
import {
  payerInput,
  payerSchema,
  payerView,
  readPayers,
  replacePayers,
  resolveDayLunch,
} from "./payers.ts";
import {
  readTipRanges,
  replaceTipRanges,
  tipRangeSchema,
} from "./tip-ranges.ts";
import {
  advanceWeekRevision,
  budgetUses,
  currentPlanSettings,
  defaultWeekStart,
  findWeek,
  findWeekByDay,
  latestPrepStart,
  nextPrepDay,
  openWeeks,
  type PlanSettingsRow,
  personToday,
  prepWeekdayFor,
  readPlanLimits,
  storedPlanSettings,
  weekdayNames,
  weekdayOf,
  weekdaySchema,
  weekEnd,
  weekStates,
  weekView,
} from "./weeks.ts";

const shared = {
  modes: ["access", "fallback"] as ("access" | "fallback")[],
  callerClass: "browser_and_agent",
  admin: false,
} as const;
const write = { ...shared, method: "POST", bodyLimit: 4096 } as const;
const date = zod.iso.date();

const settingsSchema = zod.strictObject({
  protein_floor_g: zod.number().nullable(),
  kcal_ceiling: zod.number().nullable(),
  prep_weekday: weekdaySchema,
  pending_prep_weekday: weekdaySchema.nullable(),
  keep_days: zod.number().int(),
  free_days_per_week: zod.number().int(),
  graduation_count: zod.number().int(),
  overage_cap_cents: zod.number().int(),
  weather_extra_cents: zod.number().int(),
  tip_ranges: zod.array(tipRangeSchema),
  auto_order: zod.boolean(),
});
const limitsSchema = zod.strictObject({
  protein_floor_g: zod.number().nullable(),
  kcal_ceiling: zod.number().nullable(),
});
const settingsOutput = zod.strictObject({
  settings: settingsSchema,
  limits: limitsSchema,
  payers: zod.array(payerSchema),
});
export const weekSchema = zod.strictObject({
  start_day: date,
  end_day: date,
  state: zod.enum(weekStates),
  change_note: zod.string().nullable(),
  revision: zod.number().int(),
  closed: zod.boolean(),
  days: zod.array(
    zod.strictObject({
      day: date,
      free: zod.boolean(),
      budget_use: zod.enum(budgetUses),
      lunch: zod
        .strictObject({
          payer: zod.string(),
          window: zod.strictObject({ start: zod.string(), end: zod.string() }),
          estimate_cents: zod.number().int(),
        })
        .nullable(),
    }),
  ),
});

const saveSettingsInput = zod.strictObject({
  protein_floor_g: zod.number().nullable().optional(),
  kcal_ceiling: zod.number().nullable().optional(),
  prep_weekday: weekdaySchema.optional(),
  keep_days: zod.number().optional(),
  free_days_per_week: zod.number().optional(),
  graduation_count: zod.number().optional(),
  overage_cap_cents: zod.number().optional(),
  weather_extra_cents: zod.number().optional(),
  tip_ranges: zod.array(tipRangeSchema).optional(),
  payers: zod.array(payerInput).max(10).optional(),
});

const outOfRange = () => new OperationError(400, "setting_out_of_range");
function integerWithin(value: number, low: number, high: number) {
  if (!Number.isInteger(value) || value < low || value > high)
    throw outOfRange();
  return value;
}
function limitWithin(value: number | null | undefined) {
  if (value == null) return value;
  if (!(value > 0 && value <= 10_000)) throw outOfRange();
  return value;
}

function settingsView(row: PlanSettingsRow) {
  return {
    ...row,
    auto_order: row.auto_order === 1,
    prep_weekday: weekdayNames[
      row.prep_weekday
    ] as (typeof weekdayNames)[number],
    pending_prep_weekday:
      row.pending_prep_weekday === null
        ? null
        : (weekdayNames[
            row.pending_prep_weekday
          ] as (typeof weekdayNames)[number]),
  };
}

function settingsBody(
  context: OperationContext,
  person: Person,
  now: Date,
  settings: PlanSettingsRow,
) {
  return {
    settings: {
      ...settingsView(settings),
      tip_ranges: readTipRanges(context.database, person.id),
    },
    limits: readPlanLimits(
      context.database,
      person,
      now,
      context.config,
      settings,
    ),
    payers: readPayers(context.database, person.id).map(payerView),
  };
}

const startWeekInput = zod.strictObject({ start: date.optional() });
const readWeekInput = zod.strictObject({ week_start: date.optional() });

export function readPlanWeek(
  input: zod.output<typeof readWeekInput>,
  context: OperationContext,
): { week: zod.output<typeof weekSchema> | null } {
  const person = operationPerson(context);
  const today = personToday(person, context.clock.now());
  const start =
    input.week_start ?? defaultWeekStart(context.database, person.id, today);
  const week =
    start === null ? null : findWeek(context.database, person.id, start);
  if (!week && input.week_start) throw new OperationError(404, "not_found");
  return { week: week ? weekView(context.database, week, today) : null };
}

const setDayInput = zod
  .strictObject({
    day: date,
    revision: zod.number().int().min(1),
    free: zod.boolean().optional(),
    budget_use: zod.enum(budgetUses).optional(),
    payer: zod.string().optional(),
    window: zod
      .strictObject({ start: zod.string(), end: zod.string() })
      .optional(),
    estimate_cents: zod.number().optional(),
  })
  .refine((input) =>
    [
      input.free,
      input.budget_use,
      input.payer,
      input.window,
      input.estimate_cents,
    ].some((value) => value !== undefined),
  );

export const planWeekOperations = [
  defineOperation({
    ...shared,
    name: "read_plan_settings",
    method: "GET",
    path: "/api/plan/settings",
    description:
      "Plan settings, including the tip ranges, and the effective limits. An unset protein floor reads as today's protein target; an unset kcal ceiling reads as today's base kcal target, without the activity bonus.",
    input: zod.strictObject({}),
    output: settingsOutput,
    handler(_input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const settings = currentPlanSettings(
        context.database,
        person.id,
        personToday(person, now),
      );
      return {
        status: 200,
        body: settingsBody(context, person, now, settings),
      };
    },
  }),
  defineOperation({
    ...write,
    bodyLimit: 16384,
    name: "save_plan_settings",
    path: "/api/plan/settings",
    description:
      "Save plan settings; omitted fields keep their value and null clears a limit. A new prep weekday applies after every open week has ended. Money is in integer cents. tip_ranges, when given, replaces the whole tip list: one to six ranges of up_to_miles and tip_cents, limits above 0, at most 100 and strictly rising, with up_to_miles null on the last one only. payers, when given, is the full list: payers match by name, a missing name is removed, and a payer a day from today on uses (a lunch day or a live order intent) cannot be removed or narrowed (payer_in_use), a lowered or newly set daily amount cannot sit below a day's intent estimates (day_budget_exceeded), and one only past days or finished intents used is archived. weather_extra_cents (0 to 1000000, 0 for off) is what the driver adds to the tip in bad weather. Weekdays are names, windows are local HH:MM. auto_order is not saved here.",
    input: saveSettingsInput,
    output: settingsOutput,
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const today = personToday(person, now);
      const settings = writeTransaction(context.database, () => {
        const current = currentPlanSettings(context.database, person.id, today);
        const next: PlanSettingsRow = {
          protein_floor_g:
            limitWithin(input.protein_floor_g) === undefined
              ? current.protein_floor_g
              : (input.protein_floor_g as number | null),
          kcal_ceiling:
            limitWithin(input.kcal_ceiling) === undefined
              ? current.kcal_ceiling
              : (input.kcal_ceiling as number | null),
          prep_weekday: current.prep_weekday,
          pending_prep_weekday: current.pending_prep_weekday,
          keep_days: integerWithin(input.keep_days ?? current.keep_days, 1, 7),
          free_days_per_week: integerWithin(
            input.free_days_per_week ?? current.free_days_per_week,
            0,
            7,
          ),
          graduation_count: integerWithin(
            input.graduation_count ?? current.graduation_count,
            1,
            20,
          ),
          overage_cap_cents:
            input.overage_cap_cents === undefined
              ? current.overage_cap_cents
              : cents(input.overage_cap_cents),
          weather_extra_cents: integerWithin(
            input.weather_extra_cents ?? current.weather_extra_cents,
            0,
            1_000_000,
          ),
          auto_order: current.auto_order,
        };
        if (input.prep_weekday !== undefined) {
          const wanted = weekdayNames.indexOf(input.prep_weekday);
          if (openWeeks(context.database, person.id, today).length === 0) {
            next.prep_weekday = wanted;
            next.pending_prep_weekday = null;
          } else {
            next.pending_prep_weekday =
              wanted === next.prep_weekday ? null : wanted;
          }
        }
        savePlanSettings(context.database, { user_id: person.id, ...next });
        if (input.tip_ranges)
          replaceTipRanges(context.database, person.id, input.tip_ranges);
        if (input.payers) {
          replacePayers(
            context.database,
            person.id,
            input.payers,
            today,
            now.toISOString(),
          );
          reconcilePayerCards(
            context.database,
            person.id,
            now,
            context.questionKinds,
          );
        }
        return next;
      });
      return {
        status: 200,
        body: settingsBody(context, person, now, settings),
      };
    },
  }),
  defineOperation({
    ...shared,
    callerClass: "browser",
    method: "POST",
    bodyLimit: 4096,
    name: "set_auto_order",
    path: "/api/plan/settings/auto-order",
    description:
      "Turn automatic ordering on or off. Only the person's browser session can call it.",
    input: zod.strictObject({ auto_order: zod.boolean() }),
    output: zod.strictObject({ auto_order: zod.boolean() }),
    handler(input, context) {
      const person = operationPerson(context);
      setAutoOrder(context.database, {
        user_id: person.id,
        auto_order: input.auto_order ? 1 : 0,
      });
      return { status: 200, body: { auto_order: input.auto_order } };
    },
  }),
  defineOperation({
    ...write,
    name: "start_week",
    path: "/api/plan/weeks",
    description:
      "Start a plan week of seven days from the prep weekday. Without start it begins on the next prep day after today. While a prep weekday change is pending, it begins on the first new prep weekday after every open week ends. The same start returns the existing week.",
    input: startWeekInput,
    output: zod.strictObject({ week: weekSchema }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const today = personToday(person, now);
      const { week, created } = writeTransaction(context.database, () => {
        // The saved row, not the display view: promoting the pending weekday here must reach the save below.
        const settings = storedPlanSettings(context.database, person.id);
        const open = openWeeks(context.database, person.id, today);
        const latestStart = latestPrepStart(settings, open, today);
        const start = input.start ?? nextPrepDay(settings, open, today);
        if (start === null) throw new OperationError(400, "invalid_week_start");
        const existing = findWeek(context.database, person.id, start);
        if (existing) return { week: existing, created: false };
        if (
          start < shiftDay(today, -6) ||
          start > latestStart ||
          weekdayOf(start) !== prepWeekdayFor(settings, open, start)
        )
          throw new OperationError(400, "invalid_week_start");
        // Closed weeks count too: an early start can reach days a week already holds.
        if (
          listPlanWeeks(context.database, {
            user_id: person.id,
            first_open_start: shiftDay(start, -6),
          }).some((other) => other.start_day <= weekEnd(start))
        )
          throw new OperationError(409, "week_overlap");
        if (
          settings.pending_prep_weekday !== null &&
          weekdayOf(start) === settings.pending_prep_weekday
        )
          savePlanSettings(context.database, {
            user_id: person.id,
            ...settings,
            prep_weekday: settings.pending_prep_weekday,
            pending_prep_weekday: null,
          });
        const row = insertPlanWeek(context.database, {
          user_id: person.id,
          start_day: start,
          created_at: now.toISOString(),
        });
        if (!row) throw new Error("Week insert returned no row");
        for (let offset = 0; offset < 7; offset++)
          insertPlanWeekDay(context.database, {
            user_id: person.id,
            week_id: row.id,
            day: shiftDay(start, offset),
          });
        return { week: row, created: true };
      });
      return {
        status: created ? 201 : 200,
        body: { week: weekView(context.database, week, today) },
      };
    },
  }),
  defineOperation({
    ...shared,
    name: "read_plan_week",
    method: "GET",
    path: "/api/plan/weeks/:week_start?",
    description:
      "Read a plan week by its start day. Without one it reads next week when it exists, otherwise the week containing today; week is null when there is none.",
    input: readWeekInput,
    output: zod.strictObject({ week: weekSchema.nullable() }),
    handler(input, context) {
      return {
        status: 200,
        body: readPlanWeek(input, context),
      };
    },
  }),
  defineOperation({
    ...write,
    name: "set_plan_day",
    path: "/api/plan/weeks/day",
    description:
      "Set a day's free flag or budget use (none, groceries, lunch, toss_up). A lunch or toss_up day also needs payer (a saved payer's name that allows the weekday and the lunch channel), window (local HH:MM start and end inside one of the payer's windows) and estimate_cents; omitted ones keep their stored value. A live lunch intent follows a change to the day's payer, window or estimate (an ended window, a payer rule or the payer's daily amount can refuse it, and a claimable, placing or uncertain intent cannot change: order_in_progress). A day with a live lunch intent cannot stop being a lunch day: cancel the intent first (lunch_intent_live). A changed day closes its open order_lunch_today question. Needs the week's current revision and advances it.",
    input: setDayInput,
    output: zod.strictObject({ week: weekSchema }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      const today = personToday(person, now);
      const week = writeTransaction(context.database, () => {
        const found = findWeekByDay(context.database, person.id, input.day);
        if (!found) throw new OperationError(404, "not_found");
        if (weekEnd(found.start_day) < today)
          throw new OperationError(409, "week_closed");
        if (found.revision !== input.revision)
          throw new OperationError(409, "stale_revision");
        const days = listPlanWeekDays(context.database, {
          user_id: person.id,
          week_id: found.id,
        });
        const current = days.find((row) => row.day === input.day);
        if (!current) throw new Error("Week day is missing");
        const free = input.free === undefined ? current.free === 1 : input.free;
        if (free && current.free === 0) {
          const settings = currentPlanSettings(
            context.database,
            person.id,
            today,
          );
          if (
            days.filter((row) => row.free === 1).length >=
            settings.free_days_per_week
          )
            throw new OperationError(409, "too_many_free_days");
        }
        const storedLunch =
          current.lunch_payer_id === null
            ? null
            : {
                payer_id: current.lunch_payer_id,
                start_minute: current.lunch_start_minute as number,
                end_minute: current.lunch_end_minute as number,
                estimate_cents: current.lunch_estimate_cents as number,
              };
        const lunch = resolveDayLunch(
          context.database,
          person.id,
          input.day,
          { budget_use: current.budget_use, lunch: storedLunch },
          input,
        );
        reconcileLunchIntent(
          context.database,
          person,
          now,
          input.day,
          { use: current.budget_use, lunch: storedLunch },
          { use: input.budget_use ?? current.budget_use, lunch },
        );
        const stored = {
          free: free ? 1 : 0,
          budget_use: input.budget_use ?? current.budget_use,
          lunch_payer_id: lunch?.payer_id ?? null,
          lunch_start_minute: lunch?.start_minute ?? null,
          lunch_end_minute: lunch?.end_minute ?? null,
          lunch_estimate_cents: lunch?.estimate_cents ?? null,
        };
        setPlanWeekDay(context.database, stored, {
          user_id: person.id,
          week_id: found.id,
          day: input.day,
        });
        // The open "Order lunch today?" question was raised for the old day.
        if (
          Object.entries(stored).some(
            ([column, value]) =>
              current[column as keyof typeof stored] !== value,
          )
        )
          supersedeLunchQuestions(
            context.database,
            { now: now.toISOString() },
            { user_id: person.id, subject_ref: input.day },
          );
        const advanced = advanceWeekRevision(
          context.database,
          person.id,
          input.day,
          now,
        );
        if (!advanced) throw new Error("Week vanished during set_plan_day");
        return { ...found, ...advanced };
      });
      return {
        status: 200,
        body: { week: weekView(context.database, week, today) },
      };
    },
  }),
];
