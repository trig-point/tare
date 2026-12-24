import assert from "node:assert/strict";
import { shiftDay } from "../src/logging/day.ts";
import { test } from "./support/hang-ceiling.ts";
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

async function setup(context: Parameters<typeof twoUsers>[0], now: string) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  users.setNow(now);
  return users;
}

test("unset limits read as today's targets", async (context) => {
  const { admin, database } = await setup(context, "2026-01-03T12:00:00.000Z");
  // A 250 kcal bonus for today lifts today's target but not the base-kcal ceiling.
  const burn = database.prepare(
    "INSERT INTO daily_signals VALUES (?, ?, 'active_calories', ?, 'oura', '2026-01-03T12:00:00.000Z')",
  );
  for (let ago = 1; ago <= 28; ago++)
    burn.run(admin.user.id, shiftDay("2026-01-03", -ago), 430);
  burn.run(admin.user.id, "2026-01-03", 680);
  const plan = await call(admin, "GET", "/api/plan/today");
  assert.equal(plan.body.budgets.target.kcal, 2250);
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.settings, {
    protein_floor_g: null,
    kcal_ceiling: null,
    prep_weekday: "sunday",
    pending_prep_weekday: null,
    keep_days: 4,
    free_days_per_week: 1,
    graduation_count: 5,
    overage_cap_cents: 0,
    weather_extra_cents: 0,
    tip_ranges: [
      { up_to_miles: 2, tip_cents: 400 },
      { up_to_miles: 4, tip_cents: 500 },
      { up_to_miles: null, tip_cents: 600 },
    ],
    auto_order: false,
  });
  assert.deepEqual(read.body.payers, []);
  assert.deepEqual(read.body.limits, {
    protein_floor_g: 120,
    kcal_ceiling: 2000,
  });
  const saved = await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: 150,
  });
  assert.deepEqual(saved.body.limits, {
    protein_floor_g: 150,
    kcal_ceiling: 2000,
  });
});

test("out-of-range settings are rejected and change nothing", async (context) => {
  const { admin } = await setup(context, "2026-01-03T12:00:00.000Z");
  for (const body of [
    { keep_days: 9 },
    { free_days_per_week: 2.5 },
    { graduation_count: 0 },
    { kcal_ceiling: -1 },
  ]) {
    const rejected = await call(admin, "POST", "/api/plan/settings", {
      ...body,
      protein_floor_g: 140,
    });
    assert.deepEqual(
      [rejected.status, rejected.body],
      [400, { error: { code: "setting_out_of_range" } }],
    );
  }
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.equal(read.body.settings.protein_floor_g, null);
  assert.equal(read.body.settings.keep_days, 4);
});

test("a prep weekday change waits for open weeks to end", async (context) => {
  const { admin } = await setup(context, "2026-01-03T12:00:00.000Z");
  assert.equal(
    (await call(admin, "POST", "/api/plan/weeks", { start: "2025-12-28" }))
      .status,
    201,
  );
  const saved = await call(admin, "POST", "/api/plan/settings", {
    prep_weekday: "monday",
  });
  assert.deepEqual(
    [
      saved.body.settings.prep_weekday,
      saved.body.settings.pending_prep_weekday,
    ],
    ["sunday", "monday"],
  );
  const early = await call(admin, "POST", "/api/plan/weeks", {
    start: "2026-01-04",
  });
  assert.deepEqual(
    [early.status, early.body],
    [400, { error: { code: "invalid_week_start" } }],
  );
  const next = await call(admin, "POST", "/api/plan/weeks", {});
  assert.deepEqual(
    [next.status, next.body.week.start_day],
    [201, "2026-01-05"],
  );
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.deepEqual(
    [read.body.settings.prep_weekday, read.body.settings.pending_prep_weekday],
    ["monday", null],
  );
});

test("starting a week twice returns one week", async (context) => {
  const { admin, database } = await setup(context, "2026-01-03T12:00:00.000Z");
  const first = await call(admin, "POST", "/api/plan/weeks", {});
  const second = await call(admin, "POST", "/api/plan/weeks", {
    start: "2026-01-04",
  });
  assert.deepEqual([first.status, second.status], [201, 200]);
  assert.deepEqual(second.body, first.body);
  assert.equal(first.body.week.state, "draft");
  assert.deepEqual(
    [
      first.body.week.start_day,
      first.body.week.end_day,
      first.body.week.days.length,
    ],
    ["2026-01-04", "2026-01-10", 7],
  );
  assert.deepEqual(
    database.prepare("SELECT count(*) AS count FROM plan_weeks").get(),
    { count: 1 },
  );
});

test("too many free days are rejected and the week is unchanged", async (context) => {
  const { admin } = await setup(context, "2026-01-03T12:00:00.000Z");
  const started = await call(admin, "POST", "/api/plan/weeks", {});
  const first = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision: started.body.week.revision,
    free: true,
    budget_use: "groceries",
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.week.revision, 2);
  const stale = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    revision: 1,
    free: true,
  });
  assert.deepEqual(
    [stale.status, stale.body],
    [409, { error: { code: "stale_revision" } }],
  );
  const second = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    revision: 2,
    free: true,
  });
  assert.deepEqual(
    [second.status, second.body],
    [409, { error: { code: "too_many_free_days" } }],
  );
  const read = await call(admin, "GET", "/api/plan/weeks/2026-01-04");
  assert.deepEqual(read.body.week, first.body.week);
});

test("the week default picks next week when it exists, else the week containing today", async (context) => {
  const { admin, database, setNow } = await setup(
    context,
    "2026-01-02T12:00:00.000Z",
  );
  assert.deepEqual((await call(admin, "GET", "/api/plan/weeks")).body, {
    week: null,
  });
  await call(admin, "POST", "/api/plan/weeks", { start: "2025-12-28" });
  assert.equal(
    (await call(admin, "GET", "/api/plan/weeks")).body.week.start_day,
    "2025-12-28",
  );
  setNow("2026-01-03T12:00:00.000Z");
  database.prepare("UPDATE plan_weeks SET state = 'approved'").run();
  await call(admin, "POST", "/api/plan/weeks", {});
  assert.equal(
    (await call(admin, "GET", "/api/plan/weeks")).body.week.start_day,
    "2026-01-04",
  );
  assert.equal(
    (await call(admin, "GET", "/api/plan/weeks/2025-12-28")).body.week.state,
    "approved",
  );
  setNow("2026-01-11T12:00:00.000Z");
  const closed = await call(admin, "GET", "/api/plan/weeks");
  assert.deepEqual(closed.body, { week: null });
});

test("one person never reads or changes another's settings or weeks", async (context) => {
  const { admin, member } = await setup(context, "2026-01-03T12:00:00.000Z");
  await call(admin, "POST", "/api/plan/settings", {
    keep_days: 6,
    free_days_per_week: 3,
  });
  const week = await call(admin, "POST", "/api/plan/weeks", {});
  assert.equal(
    (await call(member, "GET", "/api/plan/settings")).body.settings.keep_days,
    4,
  );
  assert.deepEqual((await call(member, "GET", "/api/plan/weeks")).body, {
    week: null,
  });
  const read = await call(member, "GET", "/api/plan/weeks/2026-01-04");
  assert.deepEqual(
    [read.status, read.body],
    [404, { error: { code: "not_found" } }],
  );
  const change = await call(member, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision: week.body.week.revision,
    free: true,
  });
  assert.deepEqual(
    [change.status, change.body],
    [404, { error: { code: "not_found" } }],
  );
  const own = await call(member, "POST", "/api/plan/weeks", {
    start: "2026-01-04",
  });
  assert.equal(own.status, 201);
  assert.equal(
    (
      await call(admin, "GET", "/api/plan/weeks/2026-01-04")
    ).body.week.days.every((day: { free: boolean }) => !day.free),
    true,
  );
});

test("a pending weekday is saved when the first new week starts after the old one closed", async (context) => {
  const { admin, setNow, database } = await setup(
    context,
    "2026-01-03T12:00:00.000Z",
  );
  await call(admin, "POST", "/api/plan/weeks", { start: "2025-12-28" });
  await call(admin, "POST", "/api/plan/settings", { prep_weekday: "monday" });
  setNow("2026-01-04T12:00:00.000Z");
  const started = await call(admin, "POST", "/api/plan/weeks", {});
  assert.deepEqual(
    [started.status, started.body.week.start_day],
    [201, "2026-01-05"],
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT prep_weekday, pending_prep_weekday FROM plan_settings WHERE user_id = ?",
      )
      .get(admin.user.id),
    { prep_weekday: 1, pending_prep_weekday: null },
  );
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.deepEqual(
    [read.body.settings.prep_weekday, read.body.settings.pending_prep_weekday],
    ["monday", null],
  );
  const again = await call(admin, "POST", "/api/plan/weeks", {});
  assert.deepEqual([again.status, again.body], [200, started.body]);
});

test("a start overlapping a closed week is rejected", async (context) => {
  const { admin, setNow, database } = await setup(
    context,
    "2026-01-03T12:00:00.000Z",
  );
  await call(admin, "POST", "/api/plan/weeks", { start: "2025-12-28" });
  setNow("2026-01-04T12:00:00.000Z");
  await call(admin, "POST", "/api/plan/settings", { prep_weekday: "monday" });
  const overlap = await call(admin, "POST", "/api/plan/weeks", {
    start: "2025-12-29",
  });
  assert.deepEqual(
    [overlap.status, overlap.body],
    [409, { error: { code: "week_overlap" } }],
  );
  assert.deepEqual(
    database.prepare("SELECT count(*) AS count FROM plan_weeks").get(),
    { count: 1 },
  );
});

test("the default start reaches the first pending weekday after every open week ends", async (context) => {
  const { admin } = await setup(context, "2026-01-05T12:00:00.000Z");
  await call(admin, "POST", "/api/plan/weeks", { start: "2026-01-04" });
  await call(admin, "POST", "/api/plan/settings", {
    prep_weekday: "wednesday",
  });
  const started = await call(admin, "POST", "/api/plan/weeks", {});
  assert.deepEqual(
    [started.status, started.body.week.start_day],
    [201, "2026-01-14"],
  );
});
