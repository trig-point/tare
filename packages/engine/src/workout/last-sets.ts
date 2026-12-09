import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { selectLastSetSession } from "../queries/workout/select-last-set-session.ts";
import { selectSessionExerciseSets } from "../queries/workout/select-session-exercise-sets.ts";
import { enteredLoad } from "../signals/merged-workouts.ts";

const loadUnit = zod.enum(["kg", "lb", "pin"]).nullable();
export const lastSets = zod.strictObject({
  day: zod.string(),
  sets: zod.array(
    zod.strictObject({
      reps: zod.number().nullable(),
      load: zod.number().nullable(),
      load_unit: loadUnit,
    }),
  ),
});
export type LastSets = zod.output<typeof lastSets>;

/** Working sets of the newest earlier session that logged this exercise, matched case-insensitively like movement cards. */
export function findLastSets(
  database: Database,
  userId: number,
  name: string,
  beforeDay: string,
): LastSets | null {
  const exercise = name.trim();
  const session = selectLastSetSession(database, {
    user_id: userId,
    before_day: beforeDay,
    exercise,
  });
  if (!session) return null;
  const rows = selectSessionExerciseSets(database, {
    user_id: userId,
    session_id: session.id,
    exercise,
  });
  return {
    day: session.day,
    sets: rows.map((row) => ({
      reps: row.reps,
      load: enteredLoad(row.load_kg, row.load_unit),
      load_unit: loadUnit.parse(row.load_unit),
    })),
  };
}
