import type { Database } from "better-sqlite3";
import { z as zod } from "zod";
import { OperationError } from "../operations/registry.ts";
import { deleteTipRanges } from "../queries/plan-weeks/delete-tip-ranges.ts";
import { insertTipRange } from "../queries/plan-weeks/insert-tip-range.ts";
import { listTipRanges } from "../queries/plan-weeks/list-tip-ranges.ts";

export const tipRangeSchema = zod.strictObject({
  up_to_miles: zod.number().nullable(),
  tip_cents: zod.number(),
});
export type TipRange = zod.infer<typeof tipRangeSchema>;

const defaultTipRanges: readonly TipRange[] = [
  { up_to_miles: 2, tip_cents: 400 },
  { up_to_miles: 4, tip_cents: 500 },
  { up_to_miles: null, tip_cents: 600 },
];

export function readTipRanges(database: Database, userId: number): TipRange[] {
  const stored = listTipRanges(database, { user_id: userId }).map(
    ({ up_to_miles, tip_cents }) => ({
      up_to_miles: up_to_miles ?? null,
      tip_cents,
    }),
  );
  return stored.length > 0
    ? stored
    : defaultTipRanges.map((range) => ({ ...range }));
}

/** One to six ranges, limits strictly rising up to 100 miles, and only the last open ended. */
function assertTipRanges(ranges: readonly TipRange[]) {
  let previous = 0;
  const valid =
    ranges.length >= 1 &&
    ranges.length <= 6 &&
    ranges.every(({ up_to_miles, tip_cents }, index) => {
      if (
        !Number.isInteger(tip_cents) ||
        tip_cents < 0 ||
        tip_cents > 1_000_000
      )
        return false;
      if (index === ranges.length - 1) return up_to_miles === null;
      if (up_to_miles === null || up_to_miles <= previous || up_to_miles > 100)
        return false;
      previous = up_to_miles;
      return true;
    });
  if (!valid) throw new OperationError(400, "setting_out_of_range");
}

/** Replaces the whole list. Callers hold the write transaction. */
export function replaceTipRanges(
  database: Database,
  userId: number,
  ranges: readonly TipRange[],
) {
  assertTipRanges(ranges);
  deleteTipRanges(database, { user_id: userId });
  ranges.forEach((range, index) =>
    insertTipRange(database, {
      user_id: userId,
      position: index + 1,
      ...range,
    }),
  );
}
