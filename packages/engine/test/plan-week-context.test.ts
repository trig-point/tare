import assert from "node:assert/strict";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { OperationError } from "../src/operations/registry.ts";
import { isGuardedOperation } from "../src/pantry/egress.ts";
import { createShoppingService } from "../src/pantry/shopping.ts";
import { listWeekBatches } from "../src/queries/prep/list-week-batches.ts";
import { listWeekContainers } from "../src/queries/prep/list-week-containers.ts";
import { accessConfig } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { bowl, importer, menu } from "./support/menu.ts";
import { grocy, grocyFetch, json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { day, workPayer } from "./support/plan-orders.ts";
import { seedBatch, setup as setupPrepBatch } from "./support/prep-batch.ts";
import { disabledStock } from "./support/stock.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";
import { twoUsers } from "./support/two-users.ts";
import { answer, approveAnswer } from "./support/week-approval.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;

// Saturday noon; the week starts Sunday 2026-01-04.
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  await json(users.admin, "/api/plan/settings", { payers: [workPayer] });
  assert.equal((await json(users.admin, "/api/plan/weeks", {})).status, 201);
  return users;
}

const read = (person: Setup["admin"], weekStart = "") =>
  json(person, `/api/plan/week-context${weekStart}`);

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
  assert.deepEqual(body.shopping, {
    status: "unavailable",
    reason: "pantry_disabled",
  });
  assert.deepEqual(body.restaurant_picks, {
    status: "unavailable",
    reason: "no_restaurant_items",
  });
  const other = (await read(member)).body;
  assert.deepEqual([other.week, other.payers], [null, []]);
});

test("read_week_context returns a planned week with its change note", async (context) => {
  const users = await setup(context);
  const { admin, database } = users;
  const chicken = bowl("Chicken bowl", 45, 600, 10);
  const oil = {
    name: "Oil",
    serving: "1 portion",
    kcal: 120,
    provenance: "published",
    source_note: "guide",
    on_by_default: true,
  };
  Object.assign(chicken.variants[0] as object, { toppings: [oil] });
  await importer(users)([menu([chicken])]);
  seedBatch(database, admin.user.id, { containers: 2 });
  database
    .prepare("UPDATE recipes SET state = 'approved' WHERE user_id = ?")
    .run(admin.user.id);
  const order = await json(admin, "/api/plan/orders", {
    day,
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    revision: 1,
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
    ["Example seeded"],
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
  assert.equal(
    body.restaurant_picks.data[0].savings_line,
    "No Oil saves 120 kcal, half saves 60",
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
  });
  const shopping = {} as ReturnType<typeof createShoppingService>;
  const egress = { ...grocy };
  const { admin, member, database } = await twoUsers(context, "access", {
    shopping,
    pantry: {
      read: () => {
        throw new OperationError(503, "pantry_unavailable");
      },
    } as never,
    stock: disabledStock,
    config: { ...accessConfig, grocy: egress },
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
          stock_unit: { id: unit, name: "Bag", name_plural: null },
          best_before_date: null,
          grams: null,
        }),
      );
  Object.assign(
    shopping,
    createShoppingService({
      database,
      config: egress,
      ownerId,
      client: createGroceryClient({
        config: egress,
        ownerId,
        fetch: fake.fetch,
      }),
    }),
  );

  const { status, body } = await read(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(
    body.shopping.data.items
      .map(
        (item: { name: string; amount: number; unit: string }) =>
          `${item.name} ${item.amount} ${item.unit}`,
      )
      .join(", "),
    "Example broccoli 2 Bags, Example flour 1 Bag, Example oats 2 Bags, Example soup 2 Bags",
  );
  assert.deepEqual([...new Set(fake.methods)], ["GET"]);
  assert.equal((await read(member)).body.shopping.reason, "forbidden");

  assert.equal(isGuardedOperation("read_week_context"), true);
  seedBatch(database, ownerId);
  egress.apiKey = "Example broccoli";
  for (const path of ["", "/2026-01-04"]) {
    const withheld = await read(admin, path);
    assert.deepEqual(
      [withheld.status, withheld.body.error.code],
      [503, "pantry_response_withheld"],
    );
  }

  database.prepare("UPDATE pantry_connection SET reset_required = 1").run();
  assert.equal(
    (await read(admin)).body.shopping.reason,
    "pantry_reset_required",
  );
});

test("read_week_context days before today have no plan and an absent chosen week is 404", async (context) => {
  const { admin, setNow } = await setup(context);
  setNow("2026-01-06T12:00:00.000Z");
  const { body } = await read(admin);
  assert.equal(
    body.day_plans
      .map((entry: { plan: unknown }) => (entry.plan ? "plan" : "null"))
      .join(),
    "null,null,plan,plan,plan,plan,plan",
  );
  assert.equal((await read(admin, "/2026-01-11")).status, 404);
});

test("read_week_context batches and containers belong to the caller", async (context) => {
  const { admin, member, database } = await setup(context);
  const first = seedBatch(database, admin.user.id, {
    name: "First",
    containers: 2,
  });
  seedBatch(database, admin.user.id, { name: "Second" });
  seedBatch(database, member.user.id, { name: "Member", containers: 3 });

  const batches = (await read(admin)).body.batches;
  assert.deepEqual(
    batches.map((batch: { containers: unknown[] }) => batch.containers.length),
    [2, 1],
  );
  const key = { user_id: admin.user.id, week_start: "2026-01-04" };
  assert.equal(listWeekBatches(database, key).length, 2);
  assert.deepEqual(
    listWeekContainers(database, key).map((container) => container.batch_id),
    [first.batchId, first.batchId, batches[1].id],
  );
});

test("read_week_context returns the batch's stored inputs after the recipe changes", async (context) => {
  const { admin, batch, rice } = await setupPrepBatch(context);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const original = planned.body.batch;
  const edited = await json(admin, "/api/recipes", {
    id: original.recipe_id,
    revision: original.recipe_revision,
    name: original.recipe_name,
    slot: original.slot,
    containers: 4,
    inputs: [{ food_id: rice, servings: 1 }],
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.recipe.inputs.length, 1);

  const { status, body } = await read(admin);
  assert.equal(status, 200);
  const [stored] = body.batches;
  assert.equal(stored.id, original.id);
  assert.deepEqual(
    stored.inputs,
    original.inputs.map(
      ({
        position,
        food_name,
        amount,
        note,
      }: {
        position: number;
        food_name: string;
        amount: string;
        note: string | null;
      }) => ({ position, food_name, amount, note }),
    ),
  );
});

test("read_week_context returns the revision the week was last submitted at", async (context) => {
  const { admin, member, database } = await passingWeek(context);
  await planDay(database, member, "UTC");
  const memberWeek = await call(member, "POST", "/api/plan/weeks", {
    start: weekStart,
  });
  assert.equal(memberWeek.status, 201);
  const submittedAt = async (person = admin) =>
    (await call(person, "GET", `/api/plan/week-context/${weekStart}`)).body.week
      .submitted_revision;
  assert.equal(await submittedAt(), null);

  const first = await weekRevision(admin);
  const raised = await submit(admin, first);
  assert.equal(raised.body.submitted, true);
  assert.equal(await submittedAt(), first);
  const note = { action: "change", note: "Swap Tuesday dinner" };
  assert.equal(
    (await answer(admin, raised.body.question_id, note)).status,
    200,
  );
  assert.equal(await submittedAt(), first);
  for (let write = 0; write < 2; write++)
    await call(admin, "POST", "/api/plan/weeks/day", {
      day: "2026-01-04",
      free: true,
      revision: await weekRevision(admin),
    });
  const later = await weekRevision(admin);
  assert.equal(later, first + 2);
  assert.equal(await submittedAt(), first);

  const again = await submit(admin, later);
  assert.equal(await submittedAt(), later);
  const approved = await answer(admin, again.body.question_id, approveAnswer());
  assert.equal(approved.status, 200);
  assert.equal(await submittedAt(), later);
  assert.equal(await submittedAt(member), null);
});
