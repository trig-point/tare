import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [
    { start: "10:00", end: "11:30" },
    { start: "14:00", end: "16:00" },
  ],
  delivery: "work",
  channels: ["groceries", "lunch"],
};

const homePayer = {
  name: "Home",
  daily_cents: null,
  weekdays: [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ],
  windows: [{ start: "08:00", end: "20:00" }],
  delivery: "home",
  channels: ["groceries"],
};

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

// Saturday noon; the week starts Sunday 2026-01-04 and Monday is its first judged day.
async function setup(context: Parameters<typeof twoUsers>[0], zone = "UTC") {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, zone);
  await planDay(users.database, users.member, zone);
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer, homePayer],
    overage_cap_cents: 400,
    protein_floor_g: 150,
    kcal_ceiling: 2100,
  });
  assert.equal(saved.status, 200);
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  assert.equal(started.status, 201);
  let revision = started.body.week.revision as number;
  const { admin } = users;
  const write = async (path: string, body: object) => {
    const result = await call(admin, "POST", path, { ...body, revision });
    assert.equal(result.status < 300, true, JSON.stringify(result.body));
    revision = (result.body.revision ?? result.body.week.revision) as number;
    return result.body;
  };
  const check = async (person = admin) => {
    const { status, body } = await call(
      person,
      "GET",
      "/api/plan/week-check/2026-01-04",
    );
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  return { ...users, write, check };
}

const monday = "2026-01-05";
const lunchDay = {
  day: monday,
  budget_use: "lunch",
  payer: "Work",
  window: { start: "10:00", end: "11:30" },
  estimate_cents: 2000,
};
type DayResult = { day: string; status: string; reasons: string[] };
const dayOf = (body: { days: DayResult[] }, day: string) =>
  body.days.find((entry) => entry.day === day) as DayResult;

test("check_week fails a lunch day whose only lunch intent is cancelled and clears once a live one exists", async (context) => {
  const { write, check } = await setup(context);
  await write("/api/plan/weeks/day", lunchDay);
  const lunch = await write("/api/plan/orders", {
    day: monday,
    purpose: "lunch",
  });
  assert.equal(
    dayOf(await check(), monday).reasons.includes("lunch_order_missing"),
    false,
  );
  await write("/api/plan/orders/cancel", { intent_id: lunch.intent.id });
  const missing = dayOf(await check(), monday);
  assert.equal(missing.status, "fail");
  assert.equal(missing.reasons.includes("lunch_order_missing"), true);
  await write("/api/plan/orders", { day: monday, purpose: "lunch" });
  assert.equal(
    dayOf(await check(), monday).reasons.includes("lunch_order_missing"),
    false,
  );
});

const tuesday = "2026-01-06";
const saturday = "2026-01-10";
const homeWindow = { start: "08:00", end: "20:00" };
const fresh = (name: string, keep_days: number, freeze = false) => ({
  name,
  quantity: "1",
  estimate_cents: 300,
  freshness: "fresh",
  keep_days,
  freeze_on_arrival: freeze,
});
const dry = (name: string, freshness: "staple" | "frozen") => ({
  name,
  quantity: "1",
  estimate_cents: 200,
  freshness,
});
const groceries = (day: string, lines: object[]) => ({
  day,
  purpose: "groceries",
  payer: "Home",
  window: homeWindow,
  lines,
});

test("order_too_early flags only fresh lines that spoil before the prep day, on a free day too", async (context) => {
  const { write, check } = await setup(context);
  const order = await write(
    "/api/plan/orders",
    groceries(tuesday, [
      fresh("Chicken", 2),
      fresh("Salmon", 2, true),
      dry("Rice", "staple"),
      dry("Peas", "frozen"),
    ]),
  );
  const early = {
    reason: "order_too_early",
    intent_id: order.intent.id,
    day: tuesday,
    position: 1,
    name: "Chicken",
    prep_day: "2026-01-11",
  };
  assert.deepEqual((await check()).orders, [early]);
  await write("/api/plan/weeks/day", { day: tuesday, free: true });
  const body = await check();
  assert.equal(dayOf(body, tuesday).status, "free");
  assert.deepEqual([body.orders, body.pass], [[early], false]);
});

test("order_too_early judges placed and failed intents, skips cancelled ones and past order days", async (context) => {
  const { write, check, database, setNow } = await setup(context);
  const names = async () =>
    (await check()).orders.map((entry: { name: string }) => entry.name);
  const ids: Record<string, number> = {};
  for (const [name, day] of [
    ["Tue", tuesday],
    ["Wed", "2026-01-07"],
    ["Thu", "2026-01-08"],
    ["Fri", "2026-01-09"],
  ] as const)
    ids[name] = (
      await write("/api/plan/orders", groceries(day, [fresh(name, 1)]))
    ).intent.id;
  database
    .prepare("UPDATE plan_order_intents SET state = 'placed' WHERE id = ?")
    .run(ids.Wed);
  database
    .prepare("UPDATE plan_order_intents SET state = 'failed' WHERE id = ?")
    .run(ids.Thu);
  await write("/api/plan/orders/cancel", { intent_id: ids.Fri });
  assert.deepEqual(await names(), ["Tue", "Wed", "Thu"]);
  setNow("2026-01-07T12:00:00.000Z");
  assert.deepEqual(await names(), ["Wed", "Thu"]);
});

test("a keep that ends on the prep day passes, and the check passes once no day fails", async (context) => {
  const { write, check, setNow } = await setup(context);
  // Saturday plus one day is the prep Sunday.
  await write("/api/plan/orders", groceries(saturday, [fresh("Exact", 1)]));
  assert.deepEqual((await check()).orders, []);
  setNow("2026-01-10T12:00:00.000Z");
  await write("/api/plan/weeks/day", { day: saturday, free: true });
  const body = await check();
  assert.deepEqual([body.orders, body.pass], [[], true]);
});

test("a pending prep weekday moves the prep day an order is judged against", async (context) => {
  const { admin, write, check } = await setup(context);
  const saved = await call(admin, "POST", "/api/plan/settings", {
    prep_weekday: "wednesday",
  });
  assert.equal(saved.status, 200);
  await write(
    "/api/plan/orders",
    groceries(tuesday, [fresh("Early short", 7), fresh("Early exact", 8)]),
  );
  await write(
    "/api/plan/orders",
    groceries(saturday, [fresh("Late short", 3), fresh("Late exact", 4)]),
  );
  const { orders } = await check();
  assert.deepEqual(
    orders.map((entry: { name: string; prep_day: string }) => [
      entry.name,
      entry.prep_day,
    ]),
    [
      ["Early short", "2026-01-14"],
      ["Late short", "2026-01-14"],
    ],
  );
});

test("an existing next week fixes the prep day after the weekday change has taken effect", async (context) => {
  const { admin, write, check, setNow } = await setup(context);
  // A week can start at most a week past today, so move to Monday first.
  setNow("2026-01-05T12:00:00.000Z");
  await call(admin, "POST", "/api/plan/settings", {
    prep_weekday: "wednesday",
  });
  const next = await call(admin, "POST", "/api/plan/weeks", {
    start: "2026-01-14",
  });
  assert.equal(next.status, 201);
  await write(
    "/api/plan/orders",
    groceries(tuesday, [fresh("Short", 7), fresh("Exact", 8)]),
  );
  assert.deepEqual(
    (await check()).orders.map((entry: { name: string; prep_day: string }) => [
      entry.name,
      entry.prep_day,
    ]),
    [["Short", "2026-01-14"]],
  );
});

test("lunch_order_missing covers only lunch days that are not free", async (context) => {
  const { write, check } = await setup(context);
  const lunchOn = (day: string, budget_use: string) => ({
    ...lunchDay,
    day,
    budget_use,
  });
  await write("/api/plan/weeks/day", lunchOn(monday, "lunch"));
  await write("/api/plan/weeks/day", lunchOn(tuesday, "toss_up"));
  await write("/api/plan/weeks/day", lunchOn("2026-01-08", "lunch"));
  await write("/api/plan/weeks/day", { day: "2026-01-08", free: true });
  const body = await check();
  const missing = body.days
    .filter((entry: DayResult) => entry.reasons.includes("lunch_order_missing"))
    .map((entry: DayResult) => entry.day);
  assert.deepEqual(missing, [monday]);
  assert.equal(dayOf(body, "2026-01-08").status, "free");
});

for (const [label, cancelledAt, flagged] of [
  ["after its window opened", "2026-01-05T10:30:00.000Z", false],
  ["before its window opened", "2026-01-05T09:00:00.000Z", true],
] as const)
  test(`on today a lunch intent cancelled ${label} ${flagged ? "does not count" : "counts"}`, async (context) => {
    const { write, check, setNow } = await setup(context);
    await write("/api/plan/weeks/day", lunchDay);
    const lunch = await write("/api/plan/orders", {
      day: monday,
      purpose: "lunch",
    });
    setNow(cancelledAt);
    await write("/api/plan/orders/cancel", { intent_id: lunch.intent.id });
    assert.equal(
      dayOf(await check(), monday).reasons.includes("lunch_order_missing"),
      flagged,
    );
  });

test("a person's check never sees another person's orders", async (context) => {
  const { admin, member, write, check } = await setup(context);
  await write("/api/plan/orders", groceries(tuesday, [fresh("Chicken", 2)]));
  await write("/api/plan/weeks/day", lunchDay);
  assert.equal((await check()).orders.length, 1);
  await call(member, "POST", "/api/plan/settings", {
    protein_floor_g: 150,
    kcal_ceiling: 2100,
  });
  await call(member, "POST", "/api/plan/weeks", { start: "2026-01-04" });
  const own = await check(member);
  assert.deepEqual([own.orders, own.pass], [[], false]);
  assert.equal(
    dayOf(own, monday).reasons.includes("lunch_order_missing"),
    false,
  );
  assert.equal((await check(admin)).orders.length, 1);
});

test("moving the day start inside a lunch window cancelled today leaves the check running", async (context) => {
  const { admin, write, check, setNow } = await setup(
    context,
    "America/New_York",
  );
  await write("/api/plan/weeks/day", lunchDay);
  const lunch = await write("/api/plan/orders", {
    day: monday,
    purpose: "lunch",
  });
  // 11:15 AM in New York, 75 minutes after the window opened.
  setNow("2026-01-05T16:15:00.000Z");
  await write("/api/plan/orders/cancel", { intent_id: lunch.intent.id });
  const missing = async () =>
    dayOf(await check(), monday).reasons.includes("lunch_order_missing");
  assert.equal(await missing(), false);
  const moved = await call(admin, "PATCH", "/api/me", {
    timezone: "America/New_York",
    day_start_hour: 11,
  });
  assert.equal(moved.status, 200);
  // The window now straddles the day start, so it has no instant to compare.
  assert.equal(await missing(), true);
});
