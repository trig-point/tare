import assert from "node:assert/strict";
import { test } from "node:test";
import { checkOrders, withLunchReasons } from "../src/plan/order-checks.ts";

test("a lunch reason fails a passing judged day and leaves free and unjudged days alone", () => {
  const base = {
    totals: null,
    alternate_totals: null,
    reasons: [],
    lunch_estimated: false,
  } as const;
  const days = (["pass", "free", "not_judged"] as const).map(
    (status, index) => ({ ...base, day: `2026-01-0${index + 5}`, status }),
  );
  const merged = withLunchReasons(
    days,
    days.map((day) => day.day),
  );
  assert.deepEqual(
    merged.map((day) => [day.status, day.reasons]),
    [
      ["fail", ["lunch_order_missing"]],
      ["free", []],
      ["not_judged", []],
    ],
  );
});

test("a free lunch day, a past one and a toss-up day are never missing a lunch order", () => {
  const day = (
    name: string,
    free: boolean,
    budget_use: "lunch" | "toss_up",
  ) => ({
    day: name,
    free,
    budget_use,
  });
  const { lunch_missing } = checkOrders({
    today: "2026-01-06",
    days: [
      day("2026-01-05", false, "lunch"),
      day("2026-01-06", true, "lunch"),
      day("2026-01-07", false, "toss_up"),
      day("2026-01-08", false, "lunch"),
    ],
    intents: [],
    prepDayFor: () => "2026-01-11",
  });
  assert.deepEqual(lunch_missing, ["2026-01-08"]);
});
