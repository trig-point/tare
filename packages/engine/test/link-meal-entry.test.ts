import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { writeTransaction } from "../src/db.ts";
import { isOrderEntry } from "../src/logging/eating-out.ts";
import { mealNutritionKinds } from "../src/meal-nutrition/index.ts";
import { createOrder } from "../src/orders/index.ts";
import { selectIntakeEntry } from "../src/queries/select-intake-entry.ts";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json, pantryHarness } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";
import { type twoUsers, twoUsers as users } from "./support/two-users.ts";

type Person = Awaited<ReturnType<typeof twoUsers>>["admin"];

/** An order meal whose nutrition question stays open. */
function addMeal(
  database: Database,
  person: Person,
  now: string,
  quantity = 1,
  delivery_date = now.slice(0, 10),
) {
  const order = writeTransaction(database, (scope) =>
    createOrder(
      scope,
      person.user,
      {
        service: `Example service ${crypto.randomUUID()}`,
        delivery_date,
        status: "scheduled",
        meals: [{ name: "Example bowl", chef: null, quantity }],
      },
      mealNutritionKinds,
      now,
    ),
  );
  return database
    .prepare("SELECT id FROM order_meals WHERE order_id = ?")
    .pluck()
    .get(order.id) as number;
}

async function answerNutrition(person: Person) {
  const { questions } = (await json(person, "/api/questions")).body;
  for (const { id } of questions)
    await json(person, "/api/questions/answer", {
      id,
      answer: {
        kcal: 600,
        protein_g: 35,
        carbs_g: 60,
        fat_g: 20,
        source: "Example label",
      },
    });
}

async function logTyped(person: Person, client_id: string = "typed") {
  const logged = await json(person, "/api/intake", {
    client_id,
    name: "Example dinner",
    kcal: 500,
  });
  assert.equal(logged.status, 201);
  return logged.body.entry as { id: number };
}

const rows = (database: Database, tables: string[]) =>
  tables.map((table) => database.prepare(`SELECT * FROM ${table}`).all());

const eatLinked = (
  person: Person,
  meal_id: number,
  revision: number,
  mutation_id: string,
) =>
  json(person, "/api/meals/eat", {
    meal_id,
    revision,
    action: "ate",
    mutation_id,
  });

for (const [quantity, status] of [
  [1, 409],
  [2, 200],
] as const)
  test(`linking an entry uses one of ${quantity} meals and delete returns it`, async (context) => {
    const harness = await pantryHarness(context, undefined, "fallback");
    const { database, admin, setNow } = harness;
    const now = "2026-01-01T12:00:00.000Z";
    setNow(now);
    const food = Number(
      database
        .prepare(
          "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, 'Example beans', 100, 'label')",
        )
        .run(admin.user.id).lastInsertRowid,
    );
    database
      .prepare(
        "INSERT INTO pantry_bindings SELECT ?, generation, 'food', ?, 7, 2, 0.5, 'valid', 'token' FROM pantry_connection",
      )
      .run(admin.user.id, food);
    const logged = await json(admin, "/api/intake", {
      client_id: "typed",
      food_id: food,
      servings: 1,
    });
    assert.equal(logged.status, 201);
    const meal = addMeal(database, admin, now, quantity);
    const kept = ["intake_entries", "days", "pantry_requests"];
    const before = rows(database, kept);
    assert.equal(before[2]?.length, 1);
    setNow("2026-01-01T13:00:00.000Z");
    const link = (revision: number) =>
      json(admin, "/api/meals/link", {
        entry_id: logged.body.entry.id,
        meal_id: meal,
        revision,
      });

    const linked = await link(1);
    assert.equal(linked.status, 200);
    assert.deepEqual(linked.body.meal, {
      id: meal,
      quantity: quantity - 1,
      revision: 2,
    });
    assert.equal(linked.body.entry.id, logged.body.entry.id);
    assert.equal("stock" in linked.body, false);
    assert.deepEqual(rows(database, kept), before);
    const stored = selectIntakeEntry(database, {
      user_id: admin.user.id,
      id: logged.body.entry.id,
    });
    assert.ok(stored);
    assert.equal(isOrderEntry(database, stored), false);
    assert.deepEqual((await link(1)).body, linked.body);
    assert.deepEqual(rows(database, kept), before);

    await answerNutrition(admin);
    const again = await eatLinked(admin, meal, 2, "eaten-later");
    assert.equal(again.status, status);
    if (status === 409)
      assert.deepEqual(again.body, { error: { code: "meal_out_of_stock" } });

    const path = `/api/intake/${logged.body.entry.id}`;
    assert.equal((await json(admin, path, {}, "DELETE")).status, 200);
    const returned = database
      .prepare("SELECT quantity, revision FROM order_meals WHERE id = ?")
      .get(meal) as { quantity: number; revision: number };
    assert.equal(returned.quantity, status === 200 ? 1 : quantity);
    const fresh = await eatLinked(admin, meal, returned.revision, "fresh");
    assert.equal(fresh.status, 200);
  });

test("every refused link changes no table", async (context) => {
  const harness = await users(context, "fallback");
  const prepared = await setup(context, "fallback", harness);
  const { database, admin, member } = harness;
  const now = "2026-01-03T12:00:00.000Z";
  assert.equal((await prepared.batch()).status, 201);
  const entry = await logTyped(admin);
  const meal = addMeal(database, admin, now);

  const soup = database
    .prepare(
      "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, 'Example soup', 100, 'estimated')",
    )
    .run(admin.user.id).lastInsertRowid;
  const item = database
    .prepare(
      "INSERT INTO planned_items (user_id, day, template_id, position, food_id, servings, created_at, updated_at) VALUES (?, '2026-01-03', ?, 1, ?, 1, ?, ?)",
    )
    .run(admin.user.id, prepared.template, soup, now, now).lastInsertRowid;
  const planned = await json(admin, "/api/plan/items/action", {
    item_id: Number(item),
    revision: 1,
    action: "ate",
    mutation_id: "planned",
  });
  assert.equal(planned.status, 200);

  const credited = await logTyped(admin, "credited");
  database
    .prepare(
      "UPDATE prep_containers SET state = 'eaten', spoil_by = '2026-01-06', eaten_entry_client_id = 'credited' WHERE id = 1",
    )
    .run();
  const long = await logTyped(admin, "x".repeat(101));

  const linkedMeal = addMeal(database, admin, now);
  const linked = await logTyped(admin, "y".repeat(100));
  const link = (person: Person, entry_id: number, meal_id: number) =>
    json(person, "/api/meals/link", { entry_id, meal_id, revision: 1 });
  assert.equal((await link(admin, linked.id, linkedMeal)).status, 200);

  const empty = addMeal(database, admin, now, 0);
  const later = addMeal(database, admin, now, 1, "2026-01-04");
  const theirs = addMeal(database, member, now);
  const stale = addMeal(database, admin, now);
  database
    .prepare("UPDATE order_meals SET revision = 2 WHERE id = ?")
    .run(stale);

  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .pluck()
    .all() as string[];
  for (const [label, person, entryId, mealId, status, code] of [
    ["missing entry", admin, 9999, meal, 404, "not_found"],
    ["another person's entry", member, entry.id, theirs, 404, "not_found"],
    ["missing meal", admin, entry.id, 9999, 404, "meal_not_found"],
    ["another person's meal", admin, entry.id, theirs, 404, "meal_not_found"],
    ["stale revision", admin, entry.id, stale, 409, "stale_revision"],
    ["none left", admin, entry.id, empty, 409, "meal_out_of_stock"],
    ["not due", admin, entry.id, later, 409, "meal_not_due"],
    ["second meal", admin, linked.id, meal, 409, "entry_already_linked"],
    [
      "planned item",
      admin,
      planned.body.entry.id,
      meal,
      409,
      "entry_already_linked",
    ],
    ["container", admin, credited.id, meal, 409, "entry_already_linked"],
    ["long id", admin, long.id, meal, 409, "entry_client_id_too_long"],
  ] as const) {
    const before = rows(database, tables);
    const response = await link(person, entryId, mealId);
    assert.deepEqual(
      [response.status, response.body],
      [status, { error: { code } }],
      label,
    );
    assert.deepEqual(rows(database, tables), before, label);
  }
});

test("an agent links a logged entry over MCP", async (context) => {
  const { app, database, admin } = await users(context, "access");
  const client = await mcpSession(context, { app, database }, admin.user.id);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return result.structuredContent as {
      entry: { id: number };
      meal: object;
    };
  };
  const logged = await call("log_food", {
    client_id: "typed",
    name: "Example dinner",
    kcal: 500,
  });
  const meal = addMeal(database, admin, "2020-01-01T12:00:00.000Z");
  const linked = await call("link_meal_entry", {
    entry_id: logged.entry.id,
    meal_id: meal,
    revision: 1,
  });
  assert.deepEqual(linked.meal, { id: meal, quantity: 0, revision: 2 });
});
