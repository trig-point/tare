import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

type Person = Parameters<typeof json>[0];
const restaurant = "Example Diner";
const range = {
  kcal_low: 600,
  kcal_high: 1000,
  source: "Invented comparable dish",
};
const half = { dish: "Example noodles", ate: 1, of: 2 };
const noodles = { ...half, ...range };
const meal = (client_id: string, ...parts: object[]) => ({
  client_id,
  restaurant,
  parts,
});
const log = (person: Person, body: object) =>
  json(person, "/api/intake/meal-parts", body);
const numbersOf = (entry: Record<string, unknown>) => [
  entry.food_id,
  entry.kcal,
  entry.kcal_low,
  entry.kcal_high,
];

test("a shared meal stays with the person who logged it", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  const mine = await log(admin, meal("shared", noodles));
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const theirs = await log(member, meal("shared", half));
  assert.equal(theirs.body.error.code, "dish_range_needed");
  const own = await log(member, meal("shared", noodles));
  assert.equal(own.status, 201);
  assert.notEqual(own.body.entries[0].food_id, mine.body.entries[0].food_id);
});

test("three share forms and an interval scale the whole dish", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const interval = {
    ate: 125,
    of: 500,
    unit: "g",
    ate_low: 100,
    ate_high: 150,
  };
  const response = await log(
    admin,
    meal(
      "shares",
      noodles,
      { ...noodles, dish: "Example rolls", ate: 3, of: 6, unit: "pieces" },
      { ...noodles, dish: "Example stew", ate: 100, of: 400, unit: "g" },
      { ...noodles, dish: "Example salad", ...interval },
    ),
  );
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(
    response.body.entries.map((entry: Record<string, unknown>) => [
      entry.portion_note,
      entry.servings,
      entry.kcal,
      entry.kcal_low,
      entry.kcal_high,
      entry.eating_out,
      entry.provenance,
    ]),
    [
      ["1 of 2", 0.5, 400, 300, 500, 1, "estimated"],
      ["3 of 6 pieces", 0.5, 400, 300, 500, 1, "estimated"],
      ["100 of 400 g", 0.25, 200, 150, 250, 1, "estimated"],
      ["125 of 500 g (100 to 150)", 0.25, 200, 120, 300, 1, "estimated"],
    ],
  );
  assert.deepEqual(response.body.kcal_range, { low: 870, high: 1550 });
  const over = await log(admin, meal("over", { ...noodles, ate: 3 }));
  assert.equal(over.body.error.code, "invalid_part");
});

test("a dish with no saved range rolls the whole meal back and is named", async (context) => {
  const setup = await twoUsers(context, "access");
  const { admin, database } = setup;
  const client = await mcpSession(context, setup, admin.user.id);
  const args = meal("failed", noodles, { ...half, dish: "Example unknown" });
  const response = await log(admin, args);
  assert.equal(response.status, 400);
  assert.equal(response.body.error.part, 2);
  assert.match(response.body.error.issues[0], /"Example unknown"/);
  const reply = await client.callTool({
    name: "log_meal_parts",
    arguments: args,
  });
  assert.deepEqual(reply.content, [
    { type: "text", text: JSON.stringify(response.body) },
  ]);
  assert.deepEqual(
    database
      .prepare(
        "SELECT (SELECT count(*) FROM foods) AS foods, (SELECT count(*) FROM intake_entries) AS entries, (SELECT count(*) FROM meal_receipts) AS receipts",
      )
      .get(),
    { foods: 0, entries: 0, receipts: 0 },
  );
});

test("a retry replays without writing and a changed payload is refused", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const first = await log(admin, meal("retry", noodles));
  // The same call again, as after a lost reply.
  const replay = await log(admin, meal("retry", noodles));
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  const changed = await log(admin, meal("retry", { ...noodles, ate: 2 }));
  assert.equal(changed.body.error.code, "mutation_conflict");
  assert.equal(
    database.prepare("SELECT count(*) FROM intake_entries").pluck().get(),
    1,
  );
});

test("the same dish at two places keeps two ranges", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const elsewhere = { restaurant: "Example Cafe" };
  const first = await log(admin, meal("diner", noodles));
  const second = await log(admin, {
    ...meal("cafe", { ...noodles, kcal_low: 200, kcal_high: 400 }),
    ...elsewhere,
  });
  const again = await log(admin, meal("diner-again", half));
  const cafeAgain = await log(admin, {
    ...meal("cafe-again", half),
    ...elsewhere,
  });
  assert.deepEqual(
    numbersOf(again.body.entries[0]),
    numbersOf(first.body.entries[0]),
  );
  assert.deepEqual(
    numbersOf(cafeAgain.body.entries[0]),
    numbersOf(second.body.entries[0]),
  );
  const found = await json(admin, "/api/foods/search", { name: "noodles" });
  assert.deepEqual(
    found.body.foods.map((food: Record<string, unknown>) => [
      food.restaurant,
      food.kcal_low,
      food.kcal_high,
    ]),
    [
      [restaurant, 600, 1000],
      ["Example Cafe", 200, 400],
    ],
  );
});

test("a saved range is reused, and a new one replaces its numbers and source", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const first = await log(admin, meal("first", { ...noodles, protein_g: 20 }));
  const reused = await log(admin, meal("reused", half));
  assert.deepEqual(
    numbersOf(reused.body.entries[0]),
    numbersOf(first.body.entries[0]),
  );
  const newer = { kcal_low: 400, kcal_high: 600, kcal: 450, source: "Newer" };
  const updated = await log(admin, meal("updated", { ...half, ...newer }));
  const food_id = first.body.entries[0].food_id;
  assert.deepEqual(numbersOf(updated.body.entries[0]), [
    food_id,
    225,
    200,
    300,
  ]);
  assert.deepEqual(
    database.prepare("SELECT kcal, protein_g, source FROM foods").all(),
    [{ kcal: 450, protein_g: null, source: "Newer" }],
  );
});

test("published numbers are kept and the reply says the range was not used", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const created = await json(admin, "/api/foods", {
    mutation_id: "7c0e6d0e-6c1a-4a53-9d0e-2f6f1a1c9b10",
    name: half.dish,
    serving_size: 1,
    serving_unit: "order",
    kcal: 900,
    kcal_low: 800,
    kcal_high: 1000,
    provenance: "label",
    source: "Invented menu",
    restaurant,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const body = meal("published", noodles, {
    ...noodles,
    dish: "Example rolls",
  });
  const response = await log(admin, body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(response.body.range_not_used, [1]);
  assert.equal(response.body.entries[0].kcal, 450);
  // The published part counts at its kcal.
  assert.deepEqual(response.body.kcal_range, { low: 750, high: 950 });
  assert.deepEqual((await log(admin, body)).body, response.body);
  assert.deepEqual(
    database
      .prepare("SELECT kcal, kcal_low FROM foods WHERE provenance = 'label'")
      .get(),
    { kcal: 900, kcal_low: 800 },
  );
});

test("a retry after the food is edited answers the same", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const published = database
    .prepare(
      "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance, source, restaurant) VALUES (?, ?, 1, 'dish', 900, 'label', 'Invented menu', ?) RETURNING id",
    )
    .pluck()
    .get(admin.user.id, half.dish, restaurant);
  const rolls = { ...noodles, dish: "Example rolls" };
  const interval = { ...noodles, ate_low: 1, ate_high: 2 };
  const body = meal("edited", interval, rolls);
  const first = await log(admin, body);
  assert.deepEqual(first.body.range_not_used, [1]);
  const edit = (id: unknown, changes: object) =>
    json(admin, `/api/foods/${id}`, changes, "PATCH");
  await edit(published, { provenance: "estimated" });
  const estimate = first.body.entries[1].food_id;
  await edit(estimate, { provenance: "label", source: "Invented menu" });
  assert.deepEqual((await log(admin, body)).body, first.body);
});

test("a saved estimate without bounds is not a range", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const created = await json(admin, "/api/foods", {
    mutation_id: "0b9f3a52-4c2e-4f57-8a6f-6f3c6b0d2a41",
    name: half.dish,
    serving_size: 1,
    serving_unit: "dish",
    kcal: 700,
    provenance: "estimated",
    restaurant,
  });
  const missing = await log(admin, meal("unbounded", half));
  assert.equal(missing.body.error?.code, "dish_range_needed");
  const updated = await log(admin, meal("bounded", noodles));
  assert.deepEqual(numbersOf(updated.body.entries[0]), [
    created.body.food.id,
    400,
    300,
    500,
  ]);
});

test("a saved food that cannot give a range neither logs nor hides an older one", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const insert = database
    .prepare(
      "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, kcal_low, kcal_high, provenance, restaurant) VALUES (?, ?, 1, 'dish', ?, ?, ?, ?, ?) RETURNING id",
    )
    .pluck();
  const save = (...numbers: (number | string | null)[]) =>
    insert.get(admin.user.id, half.dish, ...numbers, restaurant);
  save(null, null, null, "label");
  save(700, null, null, "estimated");
  const none = await log(admin, meal("none", half));
  assert.equal(none.body.error?.code, "dish_range_needed");
  const usable = save(800, 600, 1000, "estimated");
  save(700, null, null, "estimated");
  const found = await log(admin, meal("found", half));
  assert.deepEqual(numbersOf(found.body.entries[0]), [usable, 400, 300, 500]);
});

test("a one-off saved as 1 serving is not reused as a whole dish", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const oneOff = await json(admin, "/api/intake", {
    client_id: "one-off",
    name: half.dish,
    restaurant,
    kcal: 300,
  });
  assert.equal(oneOff.status, 201);
  const missing = await log(admin, meal("missing", half));
  assert.equal(missing.body.error.code, "dish_range_needed");
  const saved = await log(admin, meal("saved", noodles));
  assert.notEqual(saved.body.entries[0].food_id, oneOff.body.entry.food_id);
});

test("source-linked and regular-meal namesakes are skipped", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  database.exec(
    "INSERT INTO source_foods (id, source, source_key, name, serving_size, serving_unit, kcal, provenance, fetched_at) VALUES (1, 'usda', 'example', 'Example noodles', 1, 'dish', 100, 'verified', '2026-01-01T00:00:00.000Z')",
  );
  database
    .prepare(
      "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance, source_food_id, restaurant) VALUES (?, ?, 1, 'dish', 100, 'label', 1, ?)",
    )
    .run(admin.user.id, half.dish, restaurant);
  const regular = await json(admin, "/api/regular-meals", {
    action: "create",
    name: half.dish,
    restaurant,
    kcal: 100,
    protein_g: 5,
    baseline: "estimate",
  });
  // A regular meal is stored per meal; give it the dish shape a match needs.
  database
    .prepare(
      "UPDATE foods SET serving_unit = 'dish', restaurant = ? WHERE id = ?",
    )
    .run(restaurant, regular.body.meal.id);
  const response = await log(admin, meal("namesakes", half));
  assert.equal(response.body.error.code, "dish_range_needed");
});

test("the day range matches the fit, and a rough day counts itself as signed", async (context) => {
  let now = new Date("2026-01-01T12:00:00.000Z");
  const { admin, database } = await twoUsers(context, "fallback", {
    clock: { now: () => now },
    config: loadConfig({
      DATABASE_URL: ":memory:",
      TARE_TDEE_MIN_SIGNED_DAYS: "1",
      TARE_TDEE_MIN_WEIGH_IN_DAYS: "1",
      TARE_TDEE_MIN_SPAN_DAYS: "1",
    }),
  });
  const sign = (day: string) =>
    database
      .prepare(
        "INSERT INTO days (user_id, day, signed_off_at) VALUES (?, ?, ?) ON CONFLICT (user_id, day) DO UPDATE SET signed_off_at = excluded.signed_off_at",
      )
      .run(admin.user.id, day, now.toISOString());
  const today = async () => (await json(admin, "/api/today")).body;
  await json(admin, "/api/weights", {
    client_id: "weight",
    weight_kg: 80,
    measured_at: "2025-12-30T12:00:00.000Z",
  });
  sign("2025-12-31");
  await log(admin, meal("rough", noodles));
  await json(admin, "/api/intake", {
    client_id: "plain",
    kcal: 200,
    name: "A",
  });
  await json(admin, "/api/intake", {
    client_id: "printed",
    kcal: 100,
    name: "B",
    provenance: "label",
    source: "Package label",
  });
  const before = await today();
  // 300 to 500, then 200 at the default quarter either way, then 100 exact.
  assert.deepEqual(before.kcal_range, { low: 550, high: 850 });
  assert.equal(before.rough_day_kcal, 75);
  sign("2026-01-01");
  assert.equal((await today()).rough_day_kcal, 75);

  now = new Date("2026-01-02T12:00:00.000Z");
  const { adaptive } = (await today()).target;
  const day = (await json(admin, "/api/days/2026-01-01")).body;
  assert.deepEqual(day.kcal_range, before.kcal_range);
  assert.equal(adaptive.signed_days, 2);
  assert.equal(adaptive.high_kcal - adaptive.low_kcal, 300 / 2);

  await log(admin, meal("next", half));
  assert.equal((await today()).rough_day_kcal, 100 / 3);
  await json(admin, "/api/intake", {
    client_id: "unknown",
    name: "C",
    protein_g: 1,
  });
  const unknown = await today();
  assert.equal(unknown.kcal_range, null);
  assert.equal(unknown.rough_day_kcal, null);
});

test("today links a meal part to its owner's receipt", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  const saved = await log(admin, meal("example-receipt", noodles));
  assert.equal(saved.status, 201);
  const today = await admin.request("/api/today");
  const body = await today.json();
  assert.equal(body.entries[0].meal_client_id, "example-receipt");
  const otherToday = await member.request("/api/today");
  assert.deepEqual((await otherToday.json()).entries, []);
});
