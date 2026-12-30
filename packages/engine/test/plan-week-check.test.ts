import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

async function call(
  person: Requester,
  method: string,
  path: string,
  body?: object,
) {
  const response = await person.request(path, {
    method,
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

// Saturday noon; the week starts Sunday and Monday is its first judged day.
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  const { admin, database } = users;
  await planDay(database, admin, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const { lastInsertRowid } = database
    .prepare(
      "INSERT INTO foods (user_id, name, kcal, protein_g, provenance) VALUES (?, 'Example plate', 500, 40, 'label')",
    )
    .run(admin.user.id);
  await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: 150,
    kcal_ceiling: 2100,
  });
  await call(admin, "POST", "/api/plan/weeks", { start: "2026-01-04" });
  const plan = async (day: string, position: number, body: object) => {
    const week = (await call(admin, "GET", "/api/plan/weeks/2026-01-04")).body
      .week;
    return call(admin, "POST", "/api/plan/slot", {
      day,
      position,
      week_revision: week.revision,
      ...body,
    });
  };
  const plate = {
    needs_buying: false,
    food_id: Number(lastInsertRowid),
    servings: 2,
  };
  const check = async (person = admin) => {
    const { status, body } = await call(
      person,
      "GET",
      "/api/plan/week-check/2026-01-04",
    );
    return status === 200 ? body.days : { status, body };
  };
  return { ...users, plate, plan, check };
}

test("check_week totals planned foods and meal-kit meals per day", async (context) => {
  const { admin, member, database, plate, plan, check } = await setup(context);
  await plan("2026-01-05", 0, plate);
  await plan("2026-01-05", 1, plate);
  await plan("2026-01-06", 0, plate);
  const meal = await orderMeal(
    database,
    admin,
    "2026-01-04",
    1,
    "2026-01-03T12:00:00.000Z",
  );
  await plan("2026-01-07", 1, { meal_id: meal });
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-08",
    free: true,
    revision: 5,
  });
  const summary = (
    days: { status: string; totals: object; reasons: string[] }[],
  ) =>
    days
      .slice(1, 5)
      .map(({ status, totals, reasons }) => [status, totals, reasons]);
  assert.deepEqual(summary(await check()), [
    ["pass", { kcal: 2000, protein_g: 160 }, []],
    ["fail", { kcal: 1000, protein_g: 80 }, ["protein_short", "empty_slot"]],
    ["fail", { kcal: 600, protein_g: 35 }, ["protein_short", "empty_slot"]],
    ["free", null, []],
  ]);
  // Another person's request finds no such week.
  assert.deepEqual(await check(member), {
    status: 404,
    body: { error: { code: "not_found" } },
  });
  database.prepare("UPDATE orders SET service = 'Elsewhere'").run();
  assert.deepEqual((await check())[3].reasons, [
    "unknown_nutrition",
    "empty_slot",
  ]);
});

test("check_week on today counts logged intake once and skipped items never", async (context) => {
  const { admin, setNow, plate, plan, check } = await setup(context);
  await plan("2026-01-05", 0, plate);
  await plan("2026-01-05", 1, plate);
  setNow("2026-01-05T12:00:00.000Z");
  const [breakfast, dinner] = (await call(admin, "GET", "/api/plan")).body
    .planned_items;
  const act = (item: typeof breakfast, action: string) =>
    call(admin, "POST", "/api/plan/items/action", {
      item_id: item.id,
      revision: item.revision,
      action,
      mutation_id: `${action}-${item.id}`,
    });
  assert.equal((await act(breakfast, "ate_three_quarters")).status, 200);
  assert.equal((await act(dinner, "skip")).status, 200);
  const [sunday, monday] = await check();
  assert.equal(sunday.status, "not_judged");
  assert.deepEqual(
    [monday.totals, monday.reasons],
    [{ kcal: 750, protein_g: 60 }, ["protein_short", "empty_slot"]],
  );
});

test("check_week fails the whole check when only an order line is early", async (context) => {
  const { admin, plate, plan, setNow } = await setup(context);
  for (const day of ["2026-01-09", "2026-01-10"])
    for (const position of [0, 1])
      assert.equal((await plan(day, position, plate)).status, 201);
  const saved = await call(admin, "POST", "/api/plan/settings", {
    payers: [
      {
        name: "Home",
        daily_cents: null,
        weekdays: ["friday"],
        windows: [{ start: "08:00", end: "20:00" }],
        delivery: "home",
        channels: ["groceries"],
      },
    ],
  });
  assert.equal(saved.status, 200);
  setNow("2026-01-09T08:00:00.000Z");
  const read = async () =>
    (await call(admin, "GET", "/api/plan/week-check/2026-01-04")).body;
  const before = await read();
  const statuses = (body: { days: { status: string }[] }) =>
    body.days.map((day) => day.status);
  const judged = [...Array(5).fill("not_judged"), "pass", "pass"];
  assert.deepEqual([statuses(before), before.orders], [judged, []]);
  assert.equal(before.pass, true);
  const week = (await call(admin, "GET", "/api/plan/weeks/2026-01-04")).body
    .week;
  // Friday plus one day is Saturday, a day before the Sunday prep.
  const added = await call(admin, "POST", "/api/plan/orders", {
    day: "2026-01-09",
    revision: week.revision,
    purpose: "groceries",
    payer: "Home",
    window: { start: "08:00", end: "20:00" },
    lines: [
      {
        name: "Fish",
        quantity: "1",
        estimate_cents: 900,
        freshness: "fresh",
        keep_days: 1,
      },
    ],
  });
  assert.equal(added.status, 201);
  const after = await read();
  assert.deepEqual([statuses(after), after.orders.length], [judged, 1]);
  assert.equal(after.pass, false);
});
