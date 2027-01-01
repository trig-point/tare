import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import type { SentRow } from "../src/agent/food-tools.ts";
import { runFoodTurn } from "../src/agent/food-turn.ts";
import { loadConfig } from "../src/config.ts";
import { writeTransaction } from "../src/db.ts";
import { mealNutritionKinds } from "../src/meal-nutrition/index.ts";
import { createOrder } from "../src/orders/index.ts";
import { insertFood } from "../src/queries/insert-food.ts";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { selectPerson } from "../src/queries/select-person.ts";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

const now = "2026-01-01T00:00:00.000Z";
const completion = (content: string | null, ...calls: [string, object][]) => ({
  choices: [
    {
      finish_reason: calls.length ? "tool_calls" : "stop",
      message: {
        role: "assistant",
        content,
        ...(calls.length
          ? {
              tool_calls: calls.map(([name, args], index) => ({
                id: `call-${index}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              })),
            }
          : {}),
      },
    },
  ],
});
const search = (name: string): [string, object] => ["search_foods", { name }];
const propose = (...rows: object[]): [string, object] => [
  "propose_entries",
  { rows },
];
const row = (
  words: string,
  id: number | null = null,
  kind = "food",
  servings: unknown = 1,
) => ({
  words,
  reference: id === null ? null : { kind, id },
  servings,
});

type Sent = { messages: { role: string; content: string }[] };

/** The app with Grocy unset and a loopback provider that plays `script` in order. */
async function setup(context: TestContext, configured = true) {
  /** A function is run when its request arrives, after earlier tools have read. */
  const script: (object | (() => object))[] = [];
  const requests: Sent[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      response.setHeader("Content-Type", "application/json");
      const next = script.shift() ?? completion("Done");
      response.end(JSON.stringify(typeof next === "function" ? next() : next));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.closeAllConnections());
  context.after(() => server.close());
  const { port } = server.address() as { port: number };
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    ...(configured
      ? {
          TARE_AGENT_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          TARE_AGENT_MODEL: "fixture-model",
          TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
        }
      : {}),
  });
  assert.equal(config.grocy, null);
  const harness = await twoUsers(context, "fallback", { config });
  const { database } = harness;
  const food = (userId: number, name: string) =>
    insertFood(database, {
      user_id: userId,
      name,
      serving_size: 100,
      serving_unit: "g",
      kcal: 50,
      protein_g: 1,
      carbs_g: 1,
      fat_g: 1,
      fiber_g: null,
      kcal_low: null,
      kcal_high: null,
      provenance: "label",
      source: null,
      source_food_id: null,
      restaurant: null,
    })?.id as number;
  return {
    ...harness,
    script,
    requests,
    food,
    turn: async (rows: object[] = [], actor = harness.admin) => {
      const person = selectPerson(database, { id: actor.user.id });
      assert.ok(person);
      const body = await runFoodTurn({
        deps: {
          database,
          config,
          clock: { now: () => new Date(now) },
          dummyHash: "fixture",
          verifyPassword: async () => false,
          signInLimiter: { waiting: 0 },
        },
        identity: { person, credential: "session" },
        messages: [{ role: "user", content: "I ate example things" }],
        rows: rows as SentRow[],
        call: { signal: new AbortController().signal },
      });
      return {
        status:
          body.status === "ok" || body.status === "limit_reached" ? 200 : 503,
        body: await Response.json(body).json(),
      };
    },
    changes: () => database.prepare("SELECT total_changes()").pluck().get(),
    /** The tool results the provider was sent back. */
    results: () =>
      (requests.at(-1)?.messages ?? [])
        .filter(({ role }) => role === "tool")
        .map(({ content }) => JSON.parse(content)),
  };
}

test("food chat retries a missed plural and preserves exact and short words", async (context) => {
  const fake = await setup(context);
  const cases = [
    ["example cookies", "Example cooked rice", []],
    ["example brownies", "Example brownie", ["Example brownie"]],
    ["example fries", "Example fry", ["Example fry"]],
    ["example eggs", "Example egg", ["Example egg"]],
    ["example tomatoes", "Example tomato", ["Example tomato"]],
    ["example strawberries", "Example strawberry", ["Example strawberry"]],
    ["example glass", "Example glas", []],
    ["example gas", "Example ga", []],
    ["example chips", "Example chips", ["Example chips"]],
  ] as const;
  for (const [, name] of cases) fake.food(fake.admin.user.id, name);
  fake.food(fake.admin.user.id, "Example chip");
  fake.food(fake.admin.user.id, "Example brown rice");
  writeTransaction(fake.database, (scope) =>
    createOrder(
      scope,
      fake.admin.user,
      {
        service: "Example",
        delivery_date: "2025-12-30",
        status: "scheduled",
        meals: ["Example fry", "Example fried rice"].map((name) => ({
          name,
          chef: null,
          quantity: 1,
        })),
      },
      mealNutritionKinds,
      now,
    ),
  );
  for (const [query, , expected] of cases) {
    fake.script.push(completion(null, search(query)), completion("Done"));
    assert.equal((await fake.turn()).status, 200);
    const { foods, meals } = fake.results()[0];
    const names = (matches: { name: string }[]) =>
      matches.map(({ name }) => name);
    assert.deepEqual(names(foods), expected, query);
    assert.deepEqual(
      names(meals),
      query === "example fries" ? ["Example fry"] : [],
      query,
    );
  }
});

test("rows hold only foods this turn returned, read as this person", async (context) => {
  const fake = await setup(context);
  const { admin, member, database } = fake;
  const own = fake.food(admin.user.id, "Example oats");
  const carried = fake.food(admin.user.id, "Example carried");
  const unreturned = fake.food(admin.user.id, "Example hidden");
  const theirs = fake.food(member.user.id, "Example oats of another");
  const cached = insertSourceFood(database, {
    source: "usda",
    source_key: "1",
    name: "Example cached oats",
    brand: "Example brand",
    serving_size: 1,
    serving_unit: "cup",
    kcal: 80,
    protein_g: 2,
    carbs_g: 2,
    fat_g: 2,
    fiber_g: null,
    provenance: "label",
    fetched_at: now,
  })?.id as number;
  fake.script.push(
    completion(
      null,
      ["grocery_add_lines", { names: ["Example rice cakes"] }],
      search("oats"),
    ),
    completion(
      null,
      propose(
        row("own", own, "food", 0.5),
        row("cached", cached, "source_food", -1),
        row("carried", carried, "food", "two"),
        row("unreturned", unreturned),
        row("theirs", theirs),
        row("w".repeat(300), null, "food", 0),
      ),
      propose(row("second")),
    ),
  );
  const logged = context.mock.method(console, "log");
  const errors = context.mock.method(console, "error");
  const before = fake.changes();
  const { status, body } = await fake.turn([
    row("carried", carried),
    row("theirs", theirs),
  ]);
  assert.equal(status, 200);
  assert.deepEqual(
    [body.status, body.reply],
    ["ok", "Check these before you confirm."],
  );
  const [pantry, found] = fake.results();
  assert.deepEqual(pantry, { error: "pantry_disabled" });
  assert.deepEqual(
    found.foods.map((entry: { reference: object }) => entry.reference),
    [
      { kind: "food", id: own },
      { kind: "source_food", id: cached },
    ],
  );
  assert.equal(found.cut, false);
  assert.deepEqual(
    body.rows.map((entry: Record<string, unknown>) => [
      (entry.words as string).length > 20 ? "long" : entry.words,
      (entry.reference as { id: number } | null)?.id ?? null,
      entry.servings,
    ]),
    [
      ["own", own, 0.5],
      ["cached", cached, null],
      ["carried", carried, null],
      ["unreturned", null, 1],
      ["theirs", null, 1],
      ["long", null, null],
    ],
  );
  assert.equal(body.rows[5].words.length, 200);
  assert.deepEqual(body.rows[1].food, {
    name: "Example cached oats",
    brand: "Example brand",
    serving: "1 cup",
    kcal: 80,
    eating_out_default: false,
    can_tag_eating_out: false,
  });
  assert.equal(fake.requests.length, 2);
  assert.doesNotMatch(
    JSON.stringify(fake.requests),
    /Example oats of another|Example hidden/,
  );
  assert.equal(fake.changes(), before);
  assert.deepEqual([logged.mock.callCount(), errors.mock.callCount()], [0, 0]);
});

test("meals on hand are marked, and found by name while nutrition is pending", async (context) => {
  const fake = await setup(context);
  const { admin, database } = fake;
  await planDay(database, admin, "UTC");
  const older = await orderMeal(database, admin, "2025-12-28", 2, now);
  await orderMeal(database, admin, "2025-12-30", 1, now);
  const planned = await json(admin, "/api/plan/slot", {
    position: 0,
    meal_id: older,
  });
  assert.equal(planned.status, 201, JSON.stringify(planned.body));
  writeTransaction(database, (scope) =>
    createOrder(
      scope,
      admin.user,
      {
        service: "Example",
        delivery_date: "2025-12-31",
        status: "scheduled",
        meals: [{ name: "Example stew", chef: null, quantity: 1 }],
      },
      mealNutritionKinds,
      now,
    ),
  );
  const pending = database
    .prepare("SELECT id FROM order_meals WHERE name = 'Example stew'")
    .pluck()
    .get() as number;
  const bowl = database
    .prepare("SELECT id FROM foods WHERE name = 'Example bowl'")
    .pluck()
    .get() as number;
  fake.script.push(
    completion(null, search("example bowl"), search("STEW")),
    completion(
      "Two meals",
      propose(row("bowl", bowl), row("stew", pending, "meal")),
    ),
  );
  const before = fake.changes();
  const { body } = await fake.turn();
  assert.deepEqual(fake.results()[1].meals, [
    {
      reference: { kind: "meal", id: pending },
      name: "Example stew",
      nutrition: "pending",
    },
  ]);
  const [first, second] = body.rows;
  assert.equal(first.on_hand.meal_id, older);
  assert.equal(first.on_hand.nutrition, "known");
  assert.equal(first.on_hand.planned.id, planned.body.item.id);
  assert.equal(first.food.can_tag_eating_out, false);
  assert.deepEqual(
    [second.reference, second.food, second.on_hand.nutrition],
    [{ kind: "meal", id: pending }, null, "pending"],
  );
  assert.equal(second.on_hand.planned, null);
  assert.equal(fake.changes(), before);

  // Sent back on the card, the meal still resolves without a new search.
  fake.script.push(completion(null, propose(row("stew", pending, "meal"))));
  const again = await fake.turn([row("stew", pending, "meal")]);
  assert.equal(again.body.rows[0].on_hand.meal_id, pending);
});

test("the planned item comes only from today's selected day type", async (context) => {
  const fake = await setup(context);
  const { admin, database } = fake;
  await planDay(database, admin, "UTC");
  const meal = await orderMeal(database, admin, "2025-12-28", 2, now);
  const bowl = database
    .prepare("SELECT id FROM foods WHERE name = 'Example bowl'")
    .pluck()
    .get() as number;
  const post = async (url: string, sent: object) =>
    (await json(admin, url, sent)).body;
  const planMeal = () => post("/api/plan/slot", { position: 0, meal_id: meal });
  const plannedRow = async () => {
    fake.script.push(completion(null, propose(row("bowl", bowl))));
    const { body } = await fake.turn([row("bowl", bowl)]);
    return body.rows[0].on_hand.planned;
  };
  await planMeal();
  const slots = [
    { name: "All day", start_minute: 0, end_minute: 1440, share: 100 },
  ];
  const { template } = await post("/api/plan/templates", {
    action: "create",
    name: "Other day",
    slots,
  });
  const { day_type } = await post("/api/plan/day-types", {
    action: "create",
    name: "Other type",
    template_id: template.id,
  });
  await post("/api/plan/day-type", { day_type_id: day_type.id });
  assert.equal(await plannedRow(), null);
  const { item } = await planMeal();
  assert.deepEqual(await plannedRow(), { id: item.id, revision: 1 });
});

test("a result cut from a search cannot be proposed", async (context) => {
  const fake = await setup(context);
  const { member, database } = fake;
  const numbers = Array.from({ length: 9 }, (_entry, index) => index + 1);
  const foods = numbers.map((number) =>
    fake.food(member.user.id, `Example bar ${number}`),
  );
  writeTransaction(database, (scope) =>
    createOrder(
      scope,
      member.user,
      {
        service: "Example",
        delivery_date: "2025-12-28",
        status: "scheduled",
        meals: numbers.map((number) => ({
          name: `Example pie ${number}`,
          chef: null,
          quantity: 1,
        })),
      },
      mealNutritionKinds,
      now,
    ),
  );
  const meals = database
    .prepare("SELECT id FROM order_meals ORDER BY id")
    .pluck()
    .all() as number[];
  fake.script.push(
    completion(null, search("bar"), search("pie")),
    completion(
      null,
      propose(
        row("bar", foods[8]),
        row("pie", meals[8], "meal"),
        row("shown", meals[7], "meal"),
      ),
    ),
  );
  const { body } = await fake.turn([], member);
  assert.deepEqual(
    fake.results().map(({ cut }) => cut),
    [true, true],
  );
  assert.deepEqual(
    body.rows.map((entry: { reference: object | null }) => entry.reference),
    [null, null, { kind: "meal", id: meals[7] }],
  );
});

test("a food renamed to a secret after the last request is not answered", async (context) => {
  const fake = await setup(context);
  const id = fake.food(fake.admin.user.id, "Example oats");
  fake.script.push(completion(null, search("oats")), () => {
    fake.database
      .prepare("UPDATE foods SET name = ? WHERE id = ?")
      .run("invented-agent-placeholder", id);
    return completion(null, propose(row("oats", id)));
  });
  const { status, body } = await fake.turn();
  assert.deepEqual([status, body.status, body.rows], [503, "agent_failed", []]);
  assert.equal(fake.requests.length, 2);
});

test("too many rows is corrected, and a text answer proposes nothing", async (context) => {
  const fake = await setup(context);
  const rows = Array.from({ length: 13 }, () => row("thing"));
  fake.script.push(
    completion(null, propose(...rows), propose(row("skipped"))),
    completion(null, ["propose_entries", []], propose(row("skipped"))),
    completion(null, propose()),
    completion("Today only"),
  );
  const { body } = await fake.turn();
  assert.deepEqual(body, {
    status: "ok",
    reply: "Today only",
    limit: null,
    rows: [],
  });
  assert.deepEqual(fake.results(), [
    { error: "too_many_rows", max: 12 },
    { error: "not_run" },
    { error: "invalid_arguments" },
    { error: "not_run" },
    { error: "no_rows_answer_in_text" },
  ]);
});

test("a food name holding the provider key is never sent", async (context) => {
  const fake = await setup(context);
  const id = fake.food(fake.admin.user.id, "invented-agent-placeholder");
  const { status, body } = await fake.turn([row("thing", id)]);
  assert.deepEqual([status, body.status, body.rows], [503, "agent_failed", []]);
  assert.equal(fake.requests.length, 0);
});

test("each row takes one unit, from the planned delivery first", async (context) => {
  const fake = await setup(context);
  const { admin, database } = fake;
  await planDay(database, admin, "UTC");
  const older = await orderMeal(database, admin, "2025-12-28", 1, now);
  const newer = await orderMeal(database, admin, "2025-12-30", 1, now);
  await json(admin, "/api/plan/slot", { position: 0, meal_id: newer });
  const bowl = database
    .prepare("SELECT id FROM foods WHERE name = 'Example bowl'")
    .pluck()
    .get() as number;
  const before = fake.changes();
  const { status, body } = await json(admin, "/api/food/agent/rows", {
    rows: [row("one", bowl), row("two", bowl), row("three", bowl)],
  });
  assert.equal(status, 200);
  assert.deepEqual(
    body.rows.map(
      (read: { on_hand: { meal_id: number; planned: object | null } }) => [
        read.on_hand.meal_id,
        read.on_hand.planned !== null,
      ],
    ),
    [
      [newer, true],
      [older, false],
      [older, false],
    ],
  );
  assert.equal(fake.changes(), before);
});

test("a meal row above 1 becomes one row per meal, within the row limit", async (context) => {
  const fake = await setup(context);
  const { admin, database } = fake;
  await orderMeal(database, admin, "2025-12-28", 3, now);
  const bowl = database
    .prepare("SELECT id FROM foods WHERE name = 'Example bowl'")
    .pluck()
    .get() as number;
  const plain = fake.food(admin.user.id, "Example oats");
  const proposed = async (...rows: ReturnType<typeof row>[]) => {
    fake.script.push(completion(null, propose(...rows)));
    const { body } = await fake.turn([row("bowl", bowl), row("oats", plain)]);
    return body.rows.map((read: { servings: number }) => read.servings);
  };
  const meals = (servings: number) => row("bowl", bowl, "food", servings);
  const oats = row("oats", plain, "food", 2);
  assert.deepEqual(await proposed(meals(2)), [1, 1]);
  assert.deepEqual(await proposed(meals(1.5), oats), [1, 0.5, 2]);
  assert.deepEqual(await proposed(meals(2.0000000000000004)), [1, 1]);
  const eleven = Array.from({ length: 11 }, () => oats);
  assert.deepEqual((await proposed(meals(2), ...eleven.slice(1))).length, 12);
  assert.deepEqual((await proposed(meals(2), ...eleven))[0], 2);
});

test("a dish takes one place, no macros, and a guess only where the range changed", async (context) => {
  const fake = await setup(context);
  const dish = (name: string, place: string | null, extra: object = {}) => ({
    ...row(name),
    dish: { place, dish: name, ate: 1, of: 2, ...extra },
  });
  fake.script.push(
    completion(
      null,
      propose(dish("Noodles", "Example Diner"), dish("Rolls", "Example Cafe")),
    ),
    completion(
      null,
      propose(
        dish("Noodles", null, { low: 100, high: 200, protein_g: 5 }),
        dish("Rolls", "example diner", { low: 10, high: 20 }),
        dish("Soup", null, { low: 0, high: 20 }),
      ),
    ),
  );
  const carried = {
    ...row("noodles", null, "food", null),
    dish: {
      place: "Example Diner",
      dish: "Noodles",
      low: 100,
      high: 200,
      ate: 1,
      of: 2,
    },
  };
  const { body } = await fake.turn([carried]);
  assert.deepEqual(fake.results(), [{ error: "one_place_per_card" }]);
  assert.deepEqual(
    body.rows.map((read: { dish: Record<string, unknown> }) => [
      read.dish.place,
      read.dish.low,
      read.dish.high,
      read.dish.origin,
    ]),
    [
      ["example diner", 100, 200, "typed"],
      ["example diner", 10, 20, "guess"],
      ["example diner", null, null, null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(body), /protein/);
  // A later turn: a typed range stays, and a guess left out stays one.
  fake.script.push(
    completion(
      null,
      propose(
        dish("Noodles", null, { low: 110, high: 200 }),
        dish("Rolls", null),
      ),
    ),
  );
  const rolls = { ...carried.dish, dish: "Rolls", low: 10, high: 20 };
  const next = await fake.turn([
    carried,
    { ...carried, dish: { ...rolls, guess: true } },
  ]);
  assert.deepEqual(
    next.body.rows.map((read: { dish: Record<string, unknown> }) => [
      read.dish.low,
      read.dish.origin,
    ]),
    [
      [100, "typed"],
      [10, "guess"],
    ],
  );
});

test("a corrected place keeps a typed range; an unusable new guess blanks one", async (context) => {
  const fake = await setup(context);
  const carried = (name: string, extra: object = {}) => ({
    ...row(name, null, "food", null),
    dish: {
      place: "Example Diner",
      dish: name,
      low: 100,
      high: 200,
      ate: 1,
      of: 2,
      ...extra,
    },
  });
  const moved = (name: string, low: number, high: number) => ({
    ...row(name),
    dish: { place: "Example Cafe", dish: name, low, high, ate: 1, of: 2 },
  });
  fake.script.push(
    completion(
      null,
      propose(moved("Noodles", 100, 200), moved("Rolls", 900, 100)),
    ),
  );
  const { body } = await fake.turn([
    carried("Noodles"),
    carried("Rolls", { guess: true }),
  ]);
  assert.deepEqual(
    body.rows.map((read: { dish: Record<string, unknown> }) => [
      read.dish.low,
      read.dish.origin,
    ]),
    [
      [100, "typed"],
      [null, null],
    ],
  );
});

test("a saved estimate takes neither a typed range nor, at a new place, the fields", async (context) => {
  const fake = await setup(context);
  const save = fake.database.prepare(
    "INSERT INTO foods (user_id, name, restaurant, serving_size, serving_unit, provenance, kcal, kcal_low, kcal_high) VALUES (?, ?, 'Example Diner', 1, 'dish', 'estimated', 500, 400, 600)",
  );
  for (const name of ["Noodles", "Soup"]) save.run(fake.admin.user.id, name);
  const dish = (name: string, place: string, low: number, high: number) => ({
    ...row(name, null, "food", null),
    dish: { place, dish: name, low, high, ate: 1, of: 2 },
  });
  const read = (body: { rows: { dish: Record<string, unknown> }[] }) =>
    body.rows.map(({ dish }) => [dish.low, dish.origin]);
  fake.script.push(
    completion(null, propose(dish("Noodles", "Example Diner", 110, 200))),
    completion(null, propose(dish("Soup", "Example Cafe", 400, 600))),
  );
  const typed = await fake.turn([dish("Noodles", "Example Diner", 100, 200)]);
  assert.deepEqual(read(typed.body), [[100, "typed"]]);
  const blank = dish("Soup", "Example Diner", 400, 600);
  const moved = await fake.turn([
    { ...blank, dish: { ...blank.dish, low: null, high: null } },
  ]);
  assert.deepEqual(read(moved.body), [[400, "guess"]]);
});

test("the next turn keeps a typed range and gives a new dish the card's place", async (context) => {
  const fake = await setup(context);
  fake.database
    .prepare(
      "INSERT INTO foods (user_id, name, restaurant, serving_size, serving_unit, provenance) VALUES (?, 'Noodles', 'Example Diner', 1, 'dish', 'label')",
    )
    .run(fake.admin.user.id);
  const dish = (name: string, place: string | null) => ({
    ...row(name, null, "food", null),
    dish: { place, dish: name, low: null, high: null, ate: 1, of: 2 },
  });
  const noodles = dish("Noodles", "Example Diner");
  fake.script.push(
    completion(null, propose(dish("Noodles", null), dish("Rolls", null))),
  );
  const { body } = await fake.turn([
    { ...noodles, dish: { ...noodles.dish, low: 100, high: 200 } },
  ]);
  const [kept, added] = body.rows;
  assert.deepEqual([kept.dish.origin, kept.dish.low], ["published", 100]);
  assert.equal(added.dish.place, "Example Diner");
});
