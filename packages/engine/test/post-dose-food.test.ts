import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

async function setup(context: TestContext) {
  let now = new Date("2026-01-01T12:00:00Z");
  const { admin, member, database } = await twoUsers(context, "fallback", {
    clock: { now: () => now },
  });
  const call = async (path: string, body?: unknown, client = admin) => {
    const response = await client.request(path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { code: response.status, ...(await response.json()) };
  };
  await admin.request("/api/me", {
    method: "PATCH",
    body: JSON.stringify({ timezone: "UTC", day_start_hour: 4 }),
  });
  const shake = async (client = admin) =>
    (
      await call(
        "/api/intake",
        { client_id: "shake", name: "Example shake", protein_g: 30 },
        client,
      )
    ).entry.food_id as number;
  const food = await shake();
  const medicine = {
    name: "Example medicine",
    days: ["thu"],
    times: ["13:00"],
    next_day_food_id: food,
  };
  const { medication } = await call("/api/medications/save", medicine);
  const dose = medication.status.next_dose.public_key;
  return {
    admin,
    database,
    call,
    food,
    medicine,
    memberFood: () => shake(member),
    id: medication.id as number,
    step: (instant: string) => {
      now = new Date(instant);
    },
    answer: (action = "log", fields = {}) =>
      call(`/api/medications/doses/${action}`, { dose, ...fields }),
    suggested: async () =>
      (await call("/api/today")).food_suggestions.map(
        (row: { food_id: number }) => row.food_id,
      ),
  };
}

test("a taken dose suggests its food once, the next Tare day, until logged", async (context) => {
  const { call, medicine, answer, step, suggested, food } =
    await setup(context);
  const second = await call("/api/medications/save", {
    ...medicine,
    name: "Example other",
  });
  await answer();
  await call("/api/medications/doses/log", {
    dose: second.medication.status.next_dose.public_key,
  });
  assert.deepEqual(await suggested(), []);
  step("2026-01-02T12:00:00Z");
  assert.deepEqual(await suggested(), [food]);
  await call("/api/intake", { client_id: "eaten", food_id: food, servings: 1 });
  assert.deepEqual(await suggested(), []);
  step("2026-01-03T12:00:00Z");
  assert.deepEqual(await suggested(), []);
});

test("a dose before the day start counts for the previous Tare day", async (context) => {
  const { answer, step, suggested, food } = await setup(context);
  step("2026-01-02T12:00:00Z");
  await answer("log", { taken_at: "2026-01-02T01:00:00Z" });
  assert.deepEqual(await suggested(), [food]);
});

test("a skipped or undone dose suggests nothing", async (context) => {
  const { answer, step, suggested } = await setup(context);
  await answer("skip");
  step("2026-01-02T11:00:00Z");
  assert.deepEqual(await suggested(), []);
  await answer("undo");
  await answer("log", { taken_at: "2026-01-01T13:00:00Z" });
  await answer("undo");
  assert.deepEqual(await suggested(), []);
});

test("the food is kept by other edits, cleared by null and must be the caller's", async (context) => {
  const { call, id, food, memberFood } = await setup(context);
  const save = (fields: object) =>
    call("/api/medications/save", { id, ...fields });
  assert.equal(
    (await save({ water_ml: 100 })).medication.next_day_food_id,
    food,
  );
  assert.equal(
    (await save({ next_day_food_id: await memberFood() })).code,
    404,
  );
  await save({ next_day_food_id: null });
  const listed = await call("/api/medications");
  assert.equal(listed.medications[0].next_day_food_id, null);
});

test("an archived food is refused and no longer suggested", async (context) => {
  const { call, id, answer, step, suggested } = await setup(context);
  const meal = await call("/api/regular-meals", {
    action: "create",
    name: "Example bowl",
    baseline: "estimate",
    restaurant: "Example Cafe",
    kcal: 400,
    protein_g: 20,
    carbs_g: 40,
    fat_g: 10,
    fiber_g: 5,
  });
  const choose = { id, next_day_food_id: meal.meal.id };
  await call("/api/medications/save", choose);
  await answer();
  step("2026-01-02T12:00:00Z");
  assert.equal((await suggested()).length, 1);
  await call("/api/regular-meals", { action: "delete", id: meal.meal.id });
  assert.deepEqual(await suggested(), []);
  assert.equal((await call("/api/medications/save", choose)).code, 404);
});

test("an entry naming the food's source removes the suggestion", async (context) => {
  const { call, id, answer, step, suggested, database } = await setup(context);
  const source = database
    .prepare(
      "INSERT INTO source_foods (source, source_key, name, serving_size, serving_unit, kcal, provenance, fetched_at) VALUES ('usda', 'example', 'Example source shake', 1, 'bottle', 160, 'verified', '2026-01-01T00:00:00.000Z')",
    )
    .run().lastInsertRowid as number;
  const linked = await call("/api/foods", {
    mutation_id: "00000000-0000-4000-8000-000000000001",
    name: "Example linked shake",
    serving_size: 1,
    serving_unit: "bottle",
    kcal: 160,
    provenance: "label",
    source: "Package label",
    source_food_id: source,
  });
  await call("/api/medications/save", {
    id,
    next_day_food_id: linked.food.id,
  });
  await answer();
  step("2026-01-02T12:00:00Z");
  assert.equal((await suggested()).length, 1);
  const logged = await call("/api/intake", {
    client_id: "source",
    source_food_id: source,
    servings: 1,
  });
  assert.equal(logged.entry.food_id, null);
  assert.deepEqual(await suggested(), []);
});

test("the suggestion's key logs its food once, on any day it sits", async (context) => {
  const { admin, call, id, answer, step, food, database } =
    await setup(context);
  await call("/api/medications/save", { id, days: ["thu", "fri"] });
  await answer();
  step("2026-01-02T12:00:00Z");
  const [first] = (await call("/api/today")).food_suggestions;
  assert.equal(first.client_id, `suggested-food:2026-01-02:${food}`);
  assert.equal(first.source_food_id, null);
  const log = { client_id: first.client_id, food_id: food, servings: 1 };
  const sent = await call("/api/intake", log);
  assert.equal(sent.created, true);
  assert.equal((await call("/api/intake", log)).created, false);
  const path = `/api/intake/${sent.entry.id}`;
  const change = async (method: string, body?: object) => {
    const response = await admin.request(path, {
      method,
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  };
  await change("PATCH", { eaten_at: "2026-01-01T12:00:00Z" });
  assert.deepEqual((await call("/api/today")).food_suggestions, []);
  await change("DELETE");
  assert.deepEqual((await call("/api/today")).food_suggestions, [first]);
  assert.equal((await call("/api/intake", log)).created, true);

  const { medications } = await call("/api/medications");
  await call("/api/medications/doses/log", {
    dose: medications[0].status.next_dose.public_key,
  });
  step("2026-01-03T12:00:00Z");
  const [next] = (await call("/api/today")).food_suggestions;
  assert.equal(next.client_id, `suggested-food:2026-01-03:${food}`);
  const again = { ...log, client_id: next.client_id };
  assert.equal((await call("/api/intake", again)).created, true);
  assert.equal(
    database.prepare("SELECT count(*) FROM intake_entries").pluck().get(),
    3,
  );
});
