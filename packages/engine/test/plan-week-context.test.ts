import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { OperationError } from "../src/operations/registry.ts";
import { isGuardedOperation } from "../src/pantry/egress.ts";
import { createShoppingService } from "../src/pantry/shopping.ts";
import { accessConfig } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { bowl, importer, menu } from "./support/menu.ts";
import { grocy, grocyFetch, json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;

const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [{ start: "10:00", end: "11:30" }],
  delivery: "work",
  channels: ["groceries", "lunch"],
};

// Saturday noon; the week starts Sunday 2026-01-04.
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await json(users.admin, "/api/plan/settings", {
    payers: [workPayer],
  });
  assert.equal(saved.status, 200);
  assert.equal((await json(users.admin, "/api/plan/weeks", {})).status, 201);
  return users;
}

const read = (person: Setup["admin"]) => json(person, "/api/plan/week-context");

test("read_week_context returns the week and marks pantry, shopping and restaurant parts unavailable", async (context) => {
  const { admin, member } = await setup(context);
  const { status, body } = await read(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.week.start_day, "2026-01-04");
  assert.equal(body.week.days.length, 7);
  assert.deepEqual(
    body.payers.map((payer: { name: string }) => payer.name),
    ["Work"],
  );
  assert.deepEqual(body.pantry, { status: "unavailable", reason: "disabled" });
  assert.equal(body.shopping.status, "unavailable");
  assert.equal(body.restaurant_picks.status, "unavailable");
  const other = (await read(member)).body;
  assert.deepEqual([other.week, other.payers], [null, []]);
});

test("read_week_context returns a planned week with its change note", async (context) => {
  const users = await setup(context);
  const { admin, database } = users;
  await importer(users)([menu([bowl("Chicken bowl", 45, 600, 10)])]);
  const rice = await json(admin, "/api/foods", {
    mutation_id: crypto.randomUUID(),
    name: "Example rice",
    serving_size: 1,
    serving_unit: "cup",
    kcal: 120,
    protein_g: 2,
    provenance: "label",
    source: "Example label",
  });
  const recipe = await json(admin, "/api/recipes", {
    name: "Example rice bowl",
    slot: "Breakfast",
    containers: 4,
    inputs: [{ food_id: rice.body.food.id, servings: 4 }],
  });
  assert.equal(recipe.status, 201);
  const [question] = (await json(admin, "/api/questions")).body.questions;
  await json(admin, "/api/questions/answer", {
    id: question.id,
    answer: { action: "approve" },
  });
  const batch = await json(admin, "/api/plan/batch", {
    mutation_id: crypto.randomUUID(),
    recipe_id: recipe.body.recipe.id,
    containers: 2,
    template_id: database
      .prepare("SELECT id FROM day_templates WHERE user_id = ?")
      .pluck()
      .get(admin.user.id),
    position: 0,
    week_revision: 1,
  });
  assert.equal(batch.status, 201, JSON.stringify(batch.body));
  const order = await json(admin, "/api/plan/orders", {
    day: "2026-01-05",
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    revision: batch.body.week_revision,
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 200, freshness: "staple" },
    ],
  });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  database
    .prepare(
      "UPDATE plan_weeks SET state = 'changes_requested', change_note = 'Swap Monday' WHERE user_id = ?",
    )
    .run(admin.user.id);

  const { body } = await read(admin);
  assert.deepEqual(
    [body.week.state, body.week.change_note],
    ["changes_requested", "Swap Monday"],
  );
  assert.equal(body.day_plans[0].plan.slots[0].name, "Breakfast");
  assert.deepEqual(
    body.recipes.map((entry: { name: string }) => entry.name),
    ["Example rice bowl"],
  );
  assert.deepEqual(
    body.batches.map((entry: { containers: { state: string }[] }) =>
      entry.containers.map((container) => container.state),
    ),
    [["planned_prep", "planned_prep"]],
  );
  assert.equal(body.order_intents.length, 1);
  assert.deepEqual(
    body.restaurant_picks.data.map((pick: { item: string }) => pick.item),
    ["Chicken bowl"],
  );
});

/** Grocy lists the oats; broccoli (1 of 3 in stock) and soup (no stock row) are below minimum, rice is not, and the deactivated beans never are; the flour's stock unit changed, so its stock does not count. */
test("read_week_context lists below-minimum products without writing Grocy's list, and the egress guard covers it", async (context) => {
  const products = [
    ["Example broccoli", 3],
    ["Example soup", 2],
    ["Example rice", 1],
    ["Example oats", 2],
    ["Example beans", 2, 0],
    ["Example flour", 1],
  ].map(([name, min, active = 1], index) => ({
    id: index + 1,
    name,
    min_stock_amount: min,
    active,
    qu_id_stock: 4,
    shopping_location_id: null,
  }));
  const list = [
    { id: 101, product_id: 4, note: null, amount: 2, qu_id: 4, done: 0 },
  ].map((row) => ({ ...row, shopping_list_id: 1 }));
  const fake = grocyFetch({
    "/system/info": { grocy_version: { Version: "4.7.1" } },
    "/objects/products": products,
    "/objects/shopping_locations": [],
    "/objects/shopping_list": list,
    "/objects/quantity_units": [
      { id: 4, name: "Bag", name_plural: "Bags", active: 1 },
    ],
    "/stock/shoppinglist/add-missing-products": () => {
      throw new Error("Grocy was written");
    },
  });
  const wired: { shopping?: object } = {};
  const egress = { ...grocy };
  const { admin, member, database } = await twoUsers(context, "access", {
    shopping: new Proxy({} as never, {
      get: (_target, key) => Reflect.get(wired.shopping ?? {}, key),
    }),
    pantry: {
      read: () => {
        throw new OperationError(503, "pantry_unavailable");
      },
    } as never,
    stock: disabledStock,
    config: {
      ...loadConfig({ DATABASE_URL: ":memory:" }),
      ...accessConfig,
      grocy: egress,
    },
  });
  const ownerId = admin.user.id;
  database
    .prepare(
      "INSERT INTO pantry_connection (id, generation, url, username, user_id, last_success_at) VALUES (1, 1, ?, ?, ?, '2026-01-03T11:59:00.000Z')",
    )
    .run(grocy.url, grocy.username, ownerId);
  // The flour's stock was last counted in a unit the product no longer uses.
  for (const [id, name, amount, unit] of [
    [1, "Example broccoli", 1, 4],
    [3, "Example rice", 5, 4],
    [6, "Example flour", 5, 9],
  ] as const)
    database
      .prepare(
        "INSERT INTO pantry_products (user_id, generation, product_id, product) VALUES (?, 1, ?, ?)",
      )
      .run(
        ownerId,
        id,
        JSON.stringify({
          product_id: id,
          name,
          amount,
          stock_unit: {
            id: unit,
            name: unit === 4 ? "Bag" : "Box",
            name_plural: null,
          },
          best_before_date: null,
          grams: null,
        }),
      );
  wired.shopping = createShoppingService({
    database,
    config: egress,
    ownerId,
    client: createGroceryClient({
      config: egress,
      ownerId,
      fetch: fake.fetch,
    }),
  });

  const { status, body } = await read(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(
    body.shopping.data.items.map(
      (item: { name: string; amount: number; unit: string }) => [
        item.name,
        item.amount,
        item.unit,
      ],
    ),
    [
      ["Example broccoli", 2, "Bags"],
      ["Example flour", 1, "Bag"],
      ["Example oats", 2, "Bags"],
      ["Example soup", 2, "Bags"],
    ],
  );
  assert.equal(list.length, 1);
  assert.deepEqual([...new Set(fake.methods)], ["GET"]);
  assert.equal((await read(member)).body.shopping.reason, "forbidden");

  assert.equal(isGuardedOperation("read_week_context"), true);
  egress.apiKey = "Example broccoli";
  const withheld = await read(admin);
  assert.deepEqual(
    [withheld.status, withheld.body.error.code],
    [503, "pantry_response_withheld"],
  );
});
