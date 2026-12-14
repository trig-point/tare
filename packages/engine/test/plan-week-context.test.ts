import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [{ start: "10:00", end: "11:30" }],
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

// Saturday noon; the week starts Sunday 2026-01-04.
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
  });
  assert.equal(saved.status, 200);
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  assert.equal(started.status, 201);
  return users;
}

const read = (person: Requester, weekStart = "") =>
  call(person, "GET", `/api/plan/week-context/${weekStart}`);

test("read_week_context returns the week and marks pantry and shopping unavailable without Grocy", async (context) => {
  const { admin } = await setup(context);
  const { status, body } = await read(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.week.start_day, "2026-01-04");
  assert.equal(body.week.days.length, 7);
  assert.deepEqual(
    body.payers.map((payer: { name: string }) => payer.name),
    ["Work"],
  );
  assert.equal(body.pantry.status, "unavailable");
  assert.equal(body.shopping.status, "unavailable");
});
