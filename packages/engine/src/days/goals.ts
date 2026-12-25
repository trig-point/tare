import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import type { Person } from "../auth/middleware.ts";
import { personDayBounds } from "../calendar/time.ts";
import type { Config } from "../config.ts";
import { localDay, shiftDay } from "../logging/day.ts";
import { medicationRows } from "../medications/read.ts";
import { tareDay } from "../medications/store.ts";
import {
  defineOperation,
  OperationError,
  operationPerson,
} from "../operations/registry.ts";
import { selectHolidayDays } from "../queries/goals/select-holiday-days.ts";
import { selectIntakeRange } from "../queries/goals/select-intake-range.ts";
import { selectTargetHistory } from "../queries/goals/select-target-history.ts";
import { selectWaterDays } from "../queries/goals/select-water-days.ts";
import { listMedications } from "../queries/medications/list-medications.ts";
import { selectActivities } from "../queries/select-activities.ts";
import { activityCategory } from "../signals/activity-kinds.ts";
import { activityBonus } from "../target/activity-bonus.ts";
import { readTarget } from "../target/reader.ts";
import { readSchedule, resolveScheduledDay } from "../workout/operations.ts";
import { ledgerTotals } from "./ledger.ts";

const maxRangeDays = 400;
// A small miss on protein has no practical effect, so the goal counts as met this close.
const proteinGoalShare = 0.95;
const goalSchema = zod.strictObject({
  goal: zod.enum(["water", "medication", "protein", "kcal", "workout"]),
  medication_id: zod.number().nullable(),
  label: zod.string(),
  met: zod.boolean(),
});
type Goal = zod.infer<typeof goalSchema>;
type Range = { from: string; to: string };
type DayTarget = {
  kcal: number;
  protein_g: number;
  protein_low_g: number | null;
} | null;

function daysIn({ from, to }: Range) {
  const days: string[] = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) days.push(day);
  return days;
}

function dayTargets(
  database: Database,
  person: Person,
  range: Range,
  today: string,
  now: Date,
  config: Config,
) {
  const dayEnd = (day: string) =>
    personDayBounds(
      day,
      person.timezone,
      person.day_start_hour,
    ).end.toISOString();
  const history = selectTargetHistory(database, {
    user_id: person.id,
    before: dayEnd(range.to),
  });
  return (day: string): DayTarget => {
    if (day === today) {
      const target = readTarget(database, person, now, config);
      return target.status === "ready" ? target : null;
    }
    const end = dayEnd(day);
    const stored = history.findLast((row) => row.computed_at < end);
    if (!stored) return null;
    const bonus = activityBonus(
      database,
      { user_id: person.id, today: day },
      config,
    );
    return {
      kcal: stored.kcal + bonus.kcal,
      protein_g: stored.protein_g,
      protein_low_g: stored.protein_low_g,
    };
  };
}

function medicationGoals(
  database: Database,
  person: Person,
): Map<string, Goal[]> {
  const byDay = new Map<string, Goal[]>();
  for (const medication of listMedications(database)) {
    const { holds, doses } = medicationRows(database, medication.id);
    const applied = new Map<string, boolean>();
    for (const dose of doses) {
      // Checked on the day itself: stopping a medication turns held doses into skipped ones.
      const day = tareDay(dose.scheduled_at, person);
      if (holds.some((hold) => hold.from_date <= day && day <= hold.to_date))
        continue;
      applied.set(day, (applied.get(day) ?? true) && dose.status === "taken");
    }
    for (const [day, met] of applied) {
      const goals = byDay.get(day) ?? [];
      goals.push({
        goal: "medication",
        medication_id: medication.id,
        label: medication.name,
        met,
      });
      byDay.set(day, goals);
    }
  }
  return byDay;
}

export function readDailyGoals(
  database: Database,
  person: Person,
  range: Range,
  now: Date,
  config: Config,
) {
  const owner = { user_id: person.id, ...range };
  const today = localDay(
    now.toISOString(),
    person.timezone,
    person.day_start_hour,
  );
  const holidays = new Set(
    selectHolidayDays(database, owner).map((row) => row.day),
  );
  const water = new Set(selectWaterDays(database, owner).map((row) => row.day));
  const intake = Map.groupBy(
    selectIntakeRange(database, owner),
    (row) => row.day,
  );
  const sessions = Map.groupBy(
    selectActivities(database, owner),
    (row) => row.day,
  );
  const medications = medicationGoals(database, person);
  const targetOn = dayTargets(database, person, range, today, now, config);
  const schedule = readSchedule(database, person.id);
  return daysIn(range).map((day) => {
    // A dose still matters on a holiday; the other goals do not apply.
    if (holidays.has(day)) return { day, goals: medications.get(day) ?? [] };
    const goals: Goal[] = [
      {
        goal: "water",
        medication_id: null,
        label: "Water",
        met: water.has(day),
      },
      ...(medications.get(day) ?? []),
    ];
    const target = targetOn(day);
    const entries = intake.get(day) ?? [];
    const totals = ledgerTotals(entries);
    if (target) {
      const protein = totals.protein_g.known_subtotal;
      const proteinMet =
        protein >=
        (target.protein_low_g ?? target.protein_g * proteinGoalShare);
      // An entry missing a nutrient leaves a total short of its threshold unjudged.
      if (proteinMet || totals.protein_g.complete)
        goals.push({
          goal: "protein",
          medication_id: null,
          label: "Protein",
          met: proteinMet,
        });
      const kcal = totals.kcal.known_subtotal;
      if (!entries.length || kcal > target.kcal || totals.kcal.complete)
        goals.push({
          goal: "kcal",
          medication_id: null,
          label: "Calories",
          met: entries.length > 0 && kcal <= target.kcal,
        });
    }
    const planned = schedule
      ? resolveScheduledDay(database, person.id, schedule, day).kind
      : "rest";
    if (planned !== "rest") {
      const counted =
        planned === "lift" ? ["strength"] : ["strength", "cardio"];
      goals.push({
        goal: "workout",
        medication_id: null,
        label: "Workout",
        met: (sessions.get(day) ?? []).some((session) =>
          counted.includes(activityCategory(session.kind).category),
        ),
      });
    }
    return { day, goals };
  });
}

export const goalOperations = [
  defineOperation({
    modes: ["access", "fallback"],
    callerClass: "browser_and_agent",
    admin: false,
    name: "read_daily_goals",
    description:
      "For each day from from to to (at most 400 days, ending today or earlier), the daily goals that applied and whether each was met: water logged, each scheduled medication taken, protein at or above 95% of target (the low end of the protein range when a body scan sets one), kcal at or under target, workout on a scheduled workout day. A goal that cannot be judged is left out, and a holiday keeps only its medication goals.",
    method: "GET",
    path: "/api/daily-goals/:from/:to",
    input: zod
      .strictObject({ from: zod.iso.date(), to: zod.iso.date() })
      .refine(
        (range) =>
          range.from <= range.to &&
          shiftDay(range.from, maxRangeDays - 1) >= range.to,
      ),
    output: zod.strictObject({
      from: zod.iso.date(),
      to: zod.iso.date(),
      days: zod.array(
        zod.strictObject({ day: zod.iso.date(), goals: zod.array(goalSchema) }),
      ),
    }),
    handler(input, context) {
      const person = operationPerson(context);
      const now = context.clock.now();
      if (
        input.to >
        localDay(now.toISOString(), person.timezone, person.day_start_hour)
      )
        throw new OperationError(400, "day_in_future");
      return {
        status: 200,
        body: {
          ...input,
          days: readDailyGoals(
            context.database,
            person,
            input,
            now,
            context.config,
          ),
        },
      };
    },
  }),
];
