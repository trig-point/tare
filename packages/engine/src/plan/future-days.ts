import type { Database } from "better-sqlite3";
import type { Person } from "../auth/middleware.ts";
import { OperationError } from "../operations/registry.ts";
import { findWeekByDay, personToday } from "./weeks.ts";

/**
 * The day a plan call works on and the week holding it. A day is today or a
 * later day inside a week; a past day or one outside every week is rejected.
 */
export function resolvePlanDay(
  database: Database,
  person: Person,
  now: Date,
  requested: string | undefined,
) {
  const today = personToday(person, now);
  const day = requested ?? today;
  if (day < today) throw new OperationError(409, "day_in_past");
  const week = findWeekByDay(database, person.id, day);
  if (!week && day > today)
    throw new OperationError(409, "day_outside_open_weeks");
  return { day, today, week };
}
