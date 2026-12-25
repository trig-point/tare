import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const day = "2025-12-30";

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const { admin, member, database } = await twoUsers(context, "fallback");
  const call = async (
    path: string,
    body?: unknown,
    method = "POST",
    person = admin,
  ) => {
    const response = await person.request(
      path,
      body === undefined ? {} : { method, body: JSON.stringify(body) },
    );
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  const mark = (kcal?: number, person = admin) =>
    call("/api/days/holiday", { day, kcal }, "POST", person);
  const unmark = (person = admin) =>
    call("/api/days/holiday/remove", { day }, "POST", person);
  const read = (person = admin) =>
    call(`/api/days/${day}`, undefined, "GET", person);
  const rows = async () =>
    (await read()).entries.map(
      (entry: { name: string; kcal: number | null }) =>
        `${entry.name}=${entry.kcal}`,
    );
  const log = async (client_id: string, kcal: number | null) =>
    (
      await call("/api/intake", {
        ...{ client_id, name: client_id, kcal, protein_g: 1 },
        eaten_at: `${day}T12:00:00.000Z`,
      })
    ).entry;
  return { admin, member, database, call, mark, unmark, read, rows, log };
}

test("marking tops the day up once, a new total resizes it, unmarking restores", async (context) => {
  const { call, mark, unmark, read, rows, log } = await setup(context);
  await log("example-soup", 500);
  await log("example-tea", null);
  await mark();
  const marked = await read();
  assert.equal(marked.holiday, true);
  assert.deepEqual(await rows(), [
    "Holiday=2500",
    "example-soup=500",
    "example-tea=null",
  ]);
  const added = marked.entries[0];
  assert.deepEqual([added.provenance, added.eating_out], ["estimated", 0]);
  await log("example-late", 100);
  const { signed_off_at } = await call("/api/days/sign-off", { day });
  await mark();
  assert.equal((await read()).signed_off_at, signed_off_at);
  assert.equal((await read()).entries[0].kcal, 2500);
  await mark(4000);
  assert.equal((await read()).entries.length, 4);
  assert.equal((await read()).entries[0].kcal, 3400);
  await mark(600);
  assert.equal((await read()).entries.length, 3);
  await mark(1000);
  await unmark();
  assert.equal((await read()).holiday, false);
  assert.deepEqual(await rows(), [
    "example-soup=500",
    "example-tea=null",
    "example-late=100",
  ]);
  const future = "2026-01-02";
  const response = await (await setup(context)).admin.request(
    "/api/days/holiday",
    { method: "POST", body: JSON.stringify({ day: future }) },
  );
  assert.deepEqual(await response.json(), {
    error: { code: "day_in_future" },
  });
});

test("an entry edited or deleted by hand is never doubled or deleted by Tare", async (context) => {
  const { call, mark, unmark, read, rows, log } = await setup(context);
  await mark();
  const [first] = (await read()).entries;
  const posted = { kcal: 3000, kcal_basis: "menu" };
  await call(`/api/intake/${first.id}`, posted, "PATCH");
  await unmark();
  assert.deepEqual(await rows(), ["Holiday=3000"]);
  await mark();
  await call(`/api/intake/${first.id}`, { name: "Example pie" }, "PATCH");
  await mark(3500);
  assert.deepEqual(await rows(), ["Example pie=3500"]);
  await unmark();
  assert.deepEqual(await rows(), ["Example pie=3500"]);
  await mark(3600);
  assert.deepEqual(await rows(), ["Example pie=3600"]);
  await log("example-feast", 5000);
  await mark(3000);
  assert.deepEqual(await rows(), ["Example pie=3600", "example-feast=5000"]);
  await call(`/api/intake/${first.id}`, {}, "DELETE");
  // The next entry may reuse the deleted row id.
  await log("example-snack", 50);
  await unmark();
  assert.deepEqual(await rows(), ["example-feast=5000", "example-snack=50"]);
});

test("goals keep only medication, and a mark stays with its owner", async (context) => {
  const { member, call, mark, unmark, read } = await setup(context);
  await call("/api/medications/save", {
    name: "Example Supplement",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    times: ["09:00"],
  });
  const goals = async () =>
    (
      await call(`/api/daily-goals/2026-01-01/2026-01-01`, undefined, "GET")
    ).days[0].goals.map((goal: { goal: string }) => goal.goal);
  assert.ok((await goals()).includes("water"));
  await call("/api/days/holiday", { day: "2026-01-01" });
  assert.deepEqual(await goals(), ["medication"]);
  assert.equal((await call("/api/today", undefined, "GET")).holiday, true);

  await mark(2000, member);
  assert.equal((await read()).holiday, false);
  assert.deepEqual((await read()).entries, []);
  await mark(3000);
  await unmark(member);
  assert.equal((await read()).holiday, true);
  assert.equal((await read()).entries.length, 1);
  assert.deepEqual((await read(member)).entries, []);
});

test("a new total that keeps the entry's calories keeps the sign-off", async (context) => {
  const { call, mark, read, log } = await setup(context);
  await mark(3000);
  await log("example-late", 500);
  const [added] = (await read()).entries;
  const range = { kcal_low: 2500, kcal_high: 3500 };
  await call(`/api/intake/${added.id}`, range, "PATCH");
  await call("/api/days/sign-off", { day });
  await mark(3500);
  assert.notEqual((await read()).signed_off_at, null);
  assert.equal((await read()).entries[0].kcal_low, 2500);
  await mark(4000);
  assert.equal((await read()).signed_off_at, null);
  await call("/api/days/sign-off", { day });
  // The new total was stored above, so repeating it changes nothing.
  await mark(4000);
  assert.notEqual((await read()).signed_off_at, null);
});

test("the holiday entry takes no planned slot", async (context) => {
  const { call } = await setup(context);
  const { template } = await call("/api/plan/templates", {
    action: "create",
    name: "Example plan",
    slots: [{ name: "Lunch", start_minute: 0, end_minute: 1440, share: 100 }],
  });
  const { day_type } = await call("/api/plan/day-types", {
    ...{ action: "create", name: "Example type" },
    template_id: template.id,
  });
  await call("/api/plan/default-day-type", { day_type_id: day_type.id });
  await call("/api/profile", {
    ...{ height_cm: 170, birth_date: "1990-01-01", sex: "female" },
    ...{ activity_level: "light", goal_rate_kg_week: 0 },
  });
  await call("/api/weights", { client_id: "example-weight", weight_kg: 70 });
  await call("/api/days/holiday", { day: "2026-01-01" });
  const plan = await call("/api/plan/today", undefined, "GET");
  assert.equal(plan.budgets.slots[0].kcal.known_subtotal, 0);
});
