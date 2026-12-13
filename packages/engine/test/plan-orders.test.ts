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
const failure = (code: string, status = 409) => [status, { error: { code } }];

const line = (name: string, estimate_cents: number) => ({
  name,
  quantity: "1",
  estimate_cents,
  freshness: "staple",
});
const groceries = (revision: number, cents: number, day = "2026-01-05") => ({
  day,
  revision,
  purpose: "groceries",
  payer: "Work",
  window: { start: "10:00", end: "11:30" },
  lines: [line("Rice", cents)],
});

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
    overage_cap_cents: 400,
  });
  assert.equal(saved.status, 200);
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  assert.equal(started.status, 201);
  return { ...users, revision: started.body.week.revision as number };
}

test("an add past a capped payer's day budget is refused and succeeds after a cancel", async (context) => {
  const { admin, revision } = await setup(context);
  const first = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(revision, 1400),
  );
  assert.equal(first.status, 201);
  const second = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(first.body.revision, 1300),
  );
  assert.deepEqual(
    [second.status, second.body],
    failure("day_budget_exceeded"),
  );
  const unchanged = await call(admin, "GET", "/api/plan/orders");
  assert.equal(unchanged.body.revision, first.body.revision);
  assert.equal(unchanged.body.intents.length, 1);
  const cancelled = await call(admin, "POST", "/api/plan/orders/cancel", {
    intent_id: first.body.intent.id,
    revision: first.body.revision,
  });
  assert.equal(cancelled.status, 200);
  const replacement = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(cancelled.body.revision, 1300),
  );
  assert.equal(replacement.status, 201);
});
