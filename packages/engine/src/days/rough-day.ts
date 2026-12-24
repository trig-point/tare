import type { Database } from "better-sqlite3";
import type { z as zod } from "zod";
import { selectAdaptiveDays } from "../queries/select-adaptive-days.ts";
import type { adaptiveSchema } from "../target/adaptive.ts";
import type { kcalRangeSchema } from "./ledger.ts";

/** How far a rough day can move the fit's daily average, counting this day as signed. */
export function roughDay(
  database: Database,
  personId: number,
  day: string,
  kcal: number | null,
  range: zod.infer<typeof kcalRangeSchema>,
  adaptive: zod.infer<typeof adaptiveSchema>,
  windowDays: number,
): number | null {
  if (adaptive.status !== "eligible" || range === null || kcal === null)
    return null;
  const start = new Date(`${day}T00:00:00.000Z`);
  start.setUTCDate(start.getUTCDate() - (windowDays - 1));
  const earlier = selectAdaptiveDays(database, {
    user_id: personId,
    start: start.toISOString().slice(0, 10),
    end: day,
  }).filter((signed) => signed.day !== day);
  return Math.max(range.high - kcal, kcal - range.low) / (earlier.length + 1);
}
