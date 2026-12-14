import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CheckDay,
  type CheckItem,
  type CheckSlot,
  checkWeek,
} from "../src/index.ts";

const limits = { protein_floor_g: 150, kcal_ceiling: 2100 };
const item = (kcal: number | null, protein_g: number | null) => ({
  kcal,
  protein_g,
});
const slot = (planned: CheckItem[], extra: Partial<CheckSlot> = {}) => ({
  share_bp: 3000,
  is_lunch: false,
  planned,
  logged: [],
  ...extra,
});
// Breakfast 600/50 and dinner 800/60 around the given lunch.
const meals = (lunch: CheckItem[], dinner = [item(800, 60)]) => [
  slot([item(600, 50)]),
  slot(lunch, { is_lunch: true }),
  slot(dinner),
];
const days = (...rows: [string, CheckSlot[], Partial<CheckDay>?][]) =>
  rows.map(([day, slots, extra]) => ({
    day: `2026-01-${day}`,
    free: false,
    budget_use: "none" as const,
    slots,
    ...extra,
  }));
const logged = (items: CheckItem[], planned: CheckItem[]) =>
  slot(planned, { logged: items });

test("each day passes or fails with its reasons and totals", () => {
  const results = checkWeek(
    days(
      ["04", []],
      ["05", meals([item(640, 46)])],
      ["06", meals([item(500, 28)])],
      ["07", meals([item(900, 60)])],
      ["08", meals([item(null, null)])],
      ["09", meals([item(640, 46)], [])],
      ["10", meals([]), { budget_use: "lunch" }],
      ["11", meals([]), { free: true }],
      ["12", meals([item(900, null)])],
    ),
    limits,
    "2026-01-05",
  );
  assert.deepEqual(
    results.map((result) => [result.status, result.reasons.join()]),
    [
      ["not_judged", ""],
      ["pass", ""],
      ["fail", "protein_short"],
      ["fail", "kcal_over"],
      ["fail", "unknown_nutrition"],
      ["fail", "protein_short,empty_slot"],
      ["pass", ""],
      ["free", ""],
      ["fail", "kcal_over,unknown_nutrition"],
    ],
  );
  assert.deepEqual(results[1]?.totals, { kcal: 2040, protein_g: 156 });
  assert.deepEqual(results[2]?.totals, { kcal: 1900, protein_g: 138 });
  assert.deepEqual(results[8]?.totals, { kcal: 2300, protein_g: 110 });
  assert.deepEqual(
    [results[6]?.lunch_estimated, results[6]?.totals],
    [true, { kcal: 2030, protein_g: 155 }],
  );
});

test("a toss-up day also needs its lunch at the share to pass", () => {
  // The planned lunch reaches 150 g; the lunch at its share leaves 149 g.
  const [result] = checkWeek(
    days([
      "05",
      meals([item(640, 46)], [item(800, 54)]),
      { budget_use: "toss_up" },
    ]),
    limits,
    "2026-01-05",
  );
  assert.deepEqual(
    [
      result?.reasons,
      result?.totals,
      result?.alternate_totals,
      result?.lunch_estimated,
    ],
    [
      ["protein_short"],
      { kcal: 2040, protein_g: 150 },
      { kcal: 2030, protein_g: 149 },
      false,
    ],
  );
});

test("today counts logged intake once", () => {
  const slots = [
    slot([item(1200, 100)]),
    logged([item(450, 38)], [item(600, 50)]),
    logged([item(100, 10)], []),
  ];
  const [result] = checkWeek(days(["05", slots]), limits, "2026-01-05");
  assert.deepEqual(
    [result?.totals, result?.reasons],
    [{ kcal: 1750, protein_g: 148 }, ["protein_short"]],
  );
});

test("a lunch day credits its ordered item instead of the share, unless intake or the alternate pass applies", () => {
  const lunch_order = { kcal: 500, protein_g: 40 };
  const [ordered, loggedLunch, tossUp] = checkWeek(
    days(
      ["05", meals([]), { budget_use: "lunch", lunch_order }],
      [
        "06",
        [
          slot([item(600, 50)]),
          slot([], { is_lunch: true, logged: [item(400, 30)] }),
          slot([]),
        ],
        { budget_use: "lunch", lunch_order },
      ],
      [
        "07",
        meals([item(640, 46)], [item(800, 54)]),
        { budget_use: "toss_up", lunch_order },
      ],
    ),
    limits,
    "2026-01-05",
  );
  assert.deepEqual(
    [ordered?.totals, ordered?.lunch_estimated],
    [{ kcal: 1900, protein_g: 150 }, false],
  );
  assert.deepEqual(loggedLunch?.totals, { kcal: 1000, protein_g: 80 });
  assert.deepEqual(tossUp?.alternate_totals, { kcal: 2030, protein_g: 149 });
});
