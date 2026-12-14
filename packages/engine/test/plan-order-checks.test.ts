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
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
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
