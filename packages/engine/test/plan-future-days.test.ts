import assert from "node:assert/strict";
import { shiftDay } from "../src/logging/day.ts";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

async function call(
  person: Requester,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await person.request(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const failure = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  const soup = await planDay(users.database, users.admin, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const start = (day: string) =>
    call(users.admin, "POST", "/api/plan/weeks", { start: day });
  const revisionOf = async (weekStart: string) =>
    (await call(users.admin, "GET", `/api/plan/weeks/${weekStart}`)).body.week
      .revision as number;
  const plan = (body: object) =>
    call(users.admin, "POST", "/api/plan/slot", body);
  const wednesday = (week_revision: number) =>
    plan({
      position: 1,
      needs_buying: false,
      food_id: soup,
      day: "2026-01-07",
      week_revision,
    });
  const planned = () =>
    users.database.prepare("SELECT COUNT(*) FROM planned_items").pluck().get();
  return { ...users, soup, start, revisionOf, plan, wednesday, planned };
}

test("plans a future day inside an open week and leaves today alone", async (context) => {
  const { admin, database, start, revisionOf, wednesday } =
    await setup(context);
  await start("2026-01-04");
  // Today earns an activity bonus; a later day cannot know it.
  const burn = database.prepare(
    "INSERT INTO daily_signals VALUES (?, ?, 'active_calories', ?, 'oura', '2026-01-03T12:00:00.000Z')",
  );
  for (let ago = 1; ago <= 28; ago++)
    burn.run(admin.user.id, shiftDay("2026-01-03", -ago), 430);
  burn.run(admin.user.id, "2026-01-03", 680);
  const result = await wednesday(1);
  assert.deepEqual([result.status, result.body.week_revision], [201, 2]);
  assert.equal(await revisionOf("2026-01-04"), 2);
  const read = await call(admin, "GET", "/api/plan/2026-01-07");
  assert.deepEqual(
    read.body.planned_items.map((item: { position: number }) => item.position),
    [1],
  );
  const today = (await call(admin, "GET", "/api/plan")).body;
  assert.deepEqual(today.planned_items, []);
  assert.deepEqual(
    [today.budgets.target.kcal, today.budgets.slots[0].ended],
    [2250, true],
  );
  assert.deepEqual(
    [
      read.body.budgets.target.kcal,
      read.body.budgets.slots.map((slot: { ended: boolean }) => slot.ended),
    ],
    [2000, [false, false]],
  );
});

test("rejects past days, days outside open weeks and stale revisions", async (context) => {
  const { admin, soup, start, plan, wednesday, planned } = await setup(context);
  await start("2025-12-28");
  await start("2026-01-04");
  for (const [day, code] of [
    ["2026-01-17", "day_outside_open_weeks"],
    ["2026-01-02", "day_in_past"],
  ] as const) {
    const body = {
      position: 1,
      needs_buying: false,
      food_id: soup,
      day,
      week_revision: 1,
    };
    assert.deepEqual(await plan(body), failure(409, code));
    for (const path of [`/api/plan/${day}`, `/api/plan/today/${day}`])
      assert.deepEqual(await call(admin, "GET", path), failure(409, code));
  }
  assert.equal(await planned(), 0);
  assert.equal((await wednesday(1)).status, 201);
  assert.deepEqual(
    await plan({
      position: 0,
      food_id: soup,
      needs_buying: false,
      day: "2026-01-07",
      week_revision: 1,
    }),
    failure(409, "stale_revision"),
  );
  assert.deepEqual(
    await plan({
      position: 0,
      needs_buying: false,
      food_id: soup,
      day: "2026-01-07",
    }),
    failure(400, "week_revision_required"),
  );
  assert.equal(await planned(), 1);
});

test("a call without a day needs no revision and advances today's week; reads do not", async (context) => {
  const { admin, soup, start, revisionOf, plan } = await setup(context);
  await start("2025-12-28");
  const first = await plan({ position: 1, needs_buying: false, food_id: soup });
  assert.deepEqual([first.status, first.body.week_revision], [201, 2]);
  for (const path of ["/api/plan", "/api/plan/today", "/api/plan/2026-01-03"])
    assert.equal((await call(admin, "GET", path)).status, 200);
  assert.equal(await revisionOf("2025-12-28"), 2);
});

test("set_day_type on a future day skips old-template items and advances the week", async (context) => {
  const { admin, database, start, revisionOf, wednesday } =
    await setup(context);
  await start("2026-01-04");
  await wednesday(1);
  const post = async (path: string, body: object) =>
    (await call(admin, "POST", `/api/plan/${path}`, body)).body;
  const slots = [
    { name: "Meal", start_minute: 0, end_minute: 1440, share: 100 },
  ];
  const { template } = await post("templates", {
    action: "create",
    name: "Single",
    slots,
  });
  const { day_type } = await post("day-types", {
    action: "create",
    name: "Single type",
    template_id: template.id,
  });
  const changed = await call(admin, "POST", "/api/plan/day-type", {
    day_type_id: day_type.id,
    day: "2026-01-07",
  });
  assert.equal(changed.status, 200);
  assert.equal(await revisionOf("2026-01-04"), 3);
  assert.deepEqual(await wednesday(2), failure(409, "stale_revision"));
  assert.equal(
    database.prepare("SELECT state FROM planned_items").pluck().get(),
    "skipped",
  );
  const read = await call(admin, "GET", "/api/plan/2026-01-07");
  assert.equal(read.body.template.id, template.id);
});

test("a meal-kit meal is planned at most as many times as its quantity", async (context) => {
  const { admin, database, start, plan } = await setup(context);
  await start("2025-12-28");
  const meal = await orderMeal(
    database,
    admin,
    "2026-01-03",
    1,
    "2026-01-03T00:00:00.000Z",
  );
  const first = await plan({ position: 0, meal_id: meal });
  assert.deepEqual(
    await plan({ position: 1, meal_id: meal }),
    failure(409, "meal_fully_planned"),
  );
  // Repeating the same placement changes nothing, so it is not a second one.
  const { id, revision } = first.body.item;
  assert.equal(
    (await plan({ position: 0, meal_id: meal, item_id: id, revision })).status,
    200,
  );
});

test("another person's week is not visible or changed", async (context) => {
  const { member, database, start, revisionOf, wednesday } =
    await setup(context);
  await planDay(database, member, "UTC");
  await start("2026-01-04");
  await wednesday(1);
  const body = {
    position: 1,
    needs_buying: false,
    food_id: 1,
    day: "2026-01-07",
    week_revision: 2,
  };
  const outside = failure(409, "day_outside_open_weeks");
  assert.deepEqual(await call(member, "POST", "/api/plan/slot", body), outside);
  assert.deepEqual(await call(member, "GET", "/api/plan/2026-01-07"), outside);
  const own = (await call(member, "GET", "/api/plan")).body.day_type.id;
  const change = await call(member, "POST", "/api/plan/day-type", {
    day_type_id: own,
    day: "2026-01-07",
  });
  assert.equal(change.body.week_revision, undefined);
  assert.equal(await revisionOf("2026-01-04"), 2);
});

test("a meal row that can no longer be acted on does not use up the meal", async (context) => {
  const { admin, database, start, plan, setNow } = await setup(context);
  await start("2025-12-28");
  const meal = await orderMeal(
    database,
    admin,
    "2026-01-03",
    1,
    "2026-01-03T00:00:00.000Z",
  );
  assert.equal((await plan({ position: 0, meal_id: meal })).status, 201);
  // The day ends with the meal unlogged.
  setNow("2026-01-04T12:00:00.000Z");
  assert.equal((await plan({ position: 1, meal_id: meal })).status, 201);
  // Saving the template detaches its planned items.
  const { template } = (await call(admin, "GET", "/api/plan")).body;
  const slots = [
    { name: "Breakfast", start_minute: 0, end_minute: 600, share: 72 },
    { name: "Dinner", start_minute: 600, end_minute: 1440, share: 28 },
  ];
  const saved = {
    action: "update",
    id: template.id,
    name: "Example day",
    slots,
  };
  assert.equal(
    (await call(admin, "POST", "/api/plan/templates", saved)).status,
    200,
  );
  assert.equal((await plan({ position: 0, meal_id: meal })).status, 201);
});

test("a meal is judged against the planned day, not today", async (context) => {
  const { admin, database, start, plan } = await setup(context);
  await start("2026-01-04");
  const meal = await orderMeal(
    database,
    admin,
    "2026-01-05",
    1,
    "2026-01-03T00:00:00.000Z",
  );
  const body = { position: 1, meal_id: meal, week_revision: 1 };
  assert.deepEqual(
    await plan({ ...body, day: "2026-01-04" }),
    failure(409, "meal_not_due"),
  );
  assert.equal((await plan({ ...body, day: "2026-01-07" })).status, 201);
});

test("a meal row under a template its day no longer selects does not use up the meal", async (context) => {
  const { admin, database, plan } = await setup(context);
  const meal = await orderMeal(
    database,
    admin,
    "2026-01-03",
    1,
    "2026-01-03T00:00:00.000Z",
  );
  assert.equal((await plan({ position: 0, meal_id: meal })).status, 201);
  const slots = [
    { name: "Meal", start_minute: 0, end_minute: 1440, share: 100 },
  ];
  const post = async (path: string, body: object) =>
    (await call(admin, "POST", `/api/plan/${path}`, body)).body;
  const { template } = await post("templates", {
    action: "create",
    name: "Single",
    slots,
  });
  const { day_type } = await post("day-types", {
    action: "create",
    name: "Single type",
    template_id: template.id,
  });
  await post("day-type", { day_type_id: day_type.id });
  assert.equal((await plan({ position: 0, meal_id: meal })).status, 201);
});
