import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { localDay, shiftDay } from "../logging/day.ts";
import { listPayerNames } from "../queries/plan-payers/list-payer-names.ts";
import { advancePlanWeekRevision } from "../queries/plan-weeks/advance-plan-week-revision.ts";
import { listPlanWeekDays } from "../queries/plan-weeks/list-plan-week-days.ts";
import {
  type ListPlanWeeksResult,
  listPlanWeeks,
} from "../queries/plan-weeks/list-plan-weeks.ts";
import {
  type SelectPlanSettingsResult,
  selectPlanSettings,
} from "../queries/plan-weeks/select-plan-settings.ts";
import { selectPlanWeek } from "../queries/plan-weeks/select-plan-week.ts";
import { selectPlanWeekByDay } from "../queries/plan-weeks/select-plan-week-by-day.ts";
import { supersedeApproveWeekQuestions } from "../queries/plan-weeks/supersede-approve-week-questions.ts";
import { readTarget } from "../target/reader.ts";
import { formatClock } from "./clock.ts";

export const weekdayNames = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;
export const weekdaySchema = zod.enum(weekdayNames);
export const budgetUses = ["none", "groceries", "lunch", "toss_up"] as const;
export const weekStates = [
  "draft",
  "submitted",
  "approved",
  "changes_requested",
] as const;

export type PlanSettingsRow = Omit<SelectPlanSettingsResult, "user_id">;
export const defaultPlanSettings: PlanSettingsRow = {
  protein_floor_g: null,
  kcal_ceiling: null,
  prep_weekday: 0,
  pending_prep_weekday: null,
  keep_days: 4,
  free_days_per_week: 1,
  graduation_count: 5,
  overage_cap_cents: 0,
  weather_extra_cents: 0,
  auto_order: 0,
};

export function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00.000Z`).getUTCDay();
}

export const weekEnd = (startDay: string) => shiftDay(startDay, 6);

export function personToday(person: Person, now: Date): string {
  return localDay(now.toISOString(), person.timezone, person.day_start_hour);
}

export function findWeek(database: Database, userId: number, startDay: string) {
  return (
    selectPlanWeek(database, { user_id: userId, start_day: startDay })[0] ??
    null
  );
}

export function findWeekByDay(database: Database, userId: number, day: string) {
  return selectPlanWeekByDay(database, { user_id: userId, day })[0] ?? null;
}

/** Weeks whose last day has not ended, earliest first. */
export function openWeeks(
  database: Database,
  userId: number,
  today: string,
): ListPlanWeeksResult[] {
  return listPlanWeeks(database, {
    user_id: userId,
    first_open_start: shiftDay(today, -6),
  });
}

/** The saved row or defaults, with a pending prep weekday left as saved. */
export function storedPlanSettings(
  database: Database,
  userId: number,
): PlanSettingsRow {
  const stored = selectPlanSettings(database, { user_id: userId });
  const { user_id: _owner, ...saved } = stored ?? {
    ...defaultPlanSettings,
    user_id: userId,
  };
  return saved;
}

/** The stored row for display and edits: a pending prep weekday reads as current once no week is open. */
export function currentPlanSettings(
  database: Database,
  userId: number,
  today: string,
): PlanSettingsRow {
  const row = storedPlanSettings(database, userId);
  if (
    row.pending_prep_weekday !== null &&
    openWeeks(database, userId, today).length === 0
  ) {
    row.prep_weekday = row.pending_prep_weekday;
    row.pending_prep_weekday = null;
  }
  return row;
}

/** A week starting after every open week has ended uses the pending weekday. */
export function prepWeekdayFor(
  settings: PlanSettingsRow,
  open: ListPlanWeeksResult[],
  startDay: string,
): number {
  return settings.pending_prep_weekday !== null &&
    open.every((week) => weekEnd(week.start_day) < startDay)
    ? settings.pending_prep_weekday
    : settings.prep_weekday;
}

/** The latest day a week could start after `after`; a pending weekday starts only once every open week ends, so look that far ahead. */
export function latestPrepStart(
  settings: PlanSettingsRow,
  open: ListPlanWeeksResult[],
  after: string,
): string {
  const lastOpen = open.at(-1);
  const lastOpenEnd = lastOpen ? weekEnd(lastOpen.start_day) : after;
  return shiftDay(
    settings.pending_prep_weekday !== null && lastOpenEnd > after
      ? lastOpenEnd
      : after,
    7,
  );
}

/** The first prep day after `after`, judging each candidate day by the weekday that applies to it. */
export function nextPrepDay(
  settings: PlanSettingsRow,
  open: ListPlanWeeksResult[],
  after: string,
): string | null {
  const latest = latestPrepStart(settings, open, after);
  for (
    let candidate = shiftDay(after, 1);
    candidate <= latest;
    candidate = shiftDay(candidate, 1)
  )
    if (weekdayOf(candidate) === prepWeekdayFor(settings, open, candidate))
      return candidate;
  return null;
}

/** The week every week operation uses without a week start: next week when it exists, else the week containing today. */
export function defaultWeekStart(
  database: Database,
  userId: number,
  today: string,
): string | null {
  const open = openWeeks(database, userId, today);
  const next = open.find((week) => week.start_day > today);
  const current = open.find((week) => week.start_day <= today);
  return (next ?? current)?.start_day ?? null;
}

export function weekView(
  database: Database,
  week: ListPlanWeeksResult,
  today: string,
) {
  const state = week.state as (typeof weekStates)[number];
  const payerNames = new Map(
    listPayerNames(database, { user_id: week.user_id }).map((payer) => [
      payer.id,
      payer.name,
    ]),
  );
  const payerName = (payerId: number) => {
    const name = payerNames.get(payerId);
    if (name === undefined) throw new Error("Lunch payer is missing");
    return name;
  };
  return {
    start_day: week.start_day,
    end_day: weekEnd(week.start_day),
    state,
    change_note: week.change_note,
    revision: week.revision,
    closed: weekEnd(week.start_day) < today,
    days: listPlanWeekDays(database, {
      user_id: week.user_id,
      week_id: week.id,
    }).map((row) => ({
      day: row.day,
      free: row.free === 1,
      budget_use: row.budget_use as (typeof budgetUses)[number],
      lunch:
        row.lunch_payer_id === null
          ? null
          : {
              payer: payerName(row.lunch_payer_id),
              window: {
                start: formatClock(row.lunch_start_minute as number),
                end: formatClock(row.lunch_end_minute as number),
              },
              estimate_cents: row.lunch_estimate_cents as number,
            },
    })),
  };
}

type TargetConfig = Parameters<typeof readTarget>[3];

/** Unset limits read as today's protein target and base kcal target without the activity bonus. */
export function readPlanLimits(
  database: Database,
  person: Person,
  now: Date,
  config: TargetConfig,
  settings: PlanSettingsRow,
) {
  const target = readTarget(database, person, now, config);
  return {
    protein_floor_g:
      settings.protein_floor_g ??
      (target.status === "ready" ? target.protein_g : null),
    kcal_ceiling:
      settings.kcal_ceiling ??
      (target.status === "ready" ? target.base_kcal : null),
  };
}

/**
 * Advances the revision of the week holding the day, returns a submitted week to draft and
 * supersedes its open approval question. Returns the new revision and state, or null when no week holds the day.
 */
export function advanceWeekRevision(
  database: Database,
  userId: number,
  day: string,
  now: Date,
): { revision: number; state: (typeof weekStates)[number] } | null {
  const week = findWeekByDay(database, userId, day);
  if (!week) return null;
  const [advanced] = advancePlanWeekRevision(database, {
    user_id: userId,
    id: week.id,
    revision: week.revision,
  });
  // A write transaction holds the database, so a miss means the caller left it.
  if (!advanced) throw new Error("Week revision changed during a write");
  supersedeApproveWeekQuestions(
    database,
    { now: now.toISOString() },
    { user_id: userId, subject_ref: String(week.id) },
  );
  return {
    revision: week.revision + 1,
    state: advanced.state as (typeof weekStates)[number],
  };
}
