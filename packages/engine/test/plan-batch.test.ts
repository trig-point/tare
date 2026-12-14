import assert from "node:assert/strict";
import { writeTransaction } from "../src/db.ts";
import { createPantryStock } from "../src/pantry/requests.ts";
import { servingStep } from "../src/prep/batches.ts";
import { listPrepBatchInputs } from "../src/queries/prep/list-prep-batch-inputs.ts";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService, grocy, json } from "./support/pantry-fake.ts";
import { prepare, setup } from "./support/prep-batch.ts";
import {
  assertReturnedToDraft,
  questionRow,
  seedSubmitted,
  weekRow,
} from "./support/week-approval.ts";

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

test("a batch that fits is planned with the spec amounts, one food, four containers and one revision", async (context) => {
  const { admin, database, batch, count, revision } = await setup(context);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const { body } = planned;
  assert.equal(body.created, true);
  assert.equal(body.week_start, "2026-01-04");
  assert.equal(body.week_revision, 2);
  assert.equal(revision(), 2);
  assert.deepEqual(
    body.batch.inputs.map((input: { amount: string }) => input.amount),
    ["900 g", "1 1/4 cup dry"],
  );
  assert.ok(body.batch.scale > 1.08 && body.batch.scale < 1.09);
  assert.equal(body.batch.prep_day, "2026-01-04");
  assert.equal(body.batch.containers, 4);
  assert.equal(body.batch.container_ids.length, 4);
  assert.equal(body.batch.nutrition.kcal, 600);

  const food = database
    .prepare(
      "SELECT name, serving_size, serving_unit, kcal, protein_g, source FROM foods WHERE id = ? AND user_id = ?",
    )
    .get(body.batch.food_id, admin.user.id);
  assert.deepEqual(food, {
    name: "Example chicken and rice (2026-01-04 batch)",
    serving_size: 1,
    serving_unit: "container",
    kcal: 600,
    protein_g: 56.5,
    source: "Prep batch: Example chicken and rice, 4 containers",
  });
  assert.deepEqual(
    [
      count("prep_batches"),
      count("prep_batch_inputs"),
      count("prep_containers"),
    ],
    [1, 2, 4],
  );
  assert.deepEqual(
    database
      .prepare("SELECT DISTINCT state FROM prep_containers")
      .pluck()
      .all(),
    ["planned_prep"],
  );
  // A serving input never steps finer than a quarter of its label unit.
  assert.deepEqual(
    [servingStep(0.25), servingStep(2), servingStep(1)],
    [1, 0.25, 0.25],
  );
});

test("batches of one recipe in different weeks get different food names", async (context) => {
  const { admin, database, batch, setNow } = await setup(context);
  const first = await batch();
  setNow("2026-01-06T12:00:00.000Z");
  assert.equal(
    (await json(admin, "/api/plan/weeks", { start: "2026-01-11" })).status,
    201,
  );
  const second = await batch({ week_start: "2026-01-11" });
  assert.equal(second.status, 201);
  assert.deepEqual(
    [first.body.batch.food_id, second.body.batch.food_id].map((id) =>
      database.prepare("SELECT name FROM foods WHERE id = ?").pluck().get(id),
    ),
    [
      "Example chicken and rice (2026-01-04 batch)",
      "Example chicken and rice (2026-01-11 batch)",
    ],
  );
});

test("each rejection writes nothing and leaves the week revision unchanged", async (context) => {
  const { admin, batch, draft, written, revision, setNow } =
    await setup(context);
  const before = written();
  const second = (await draft("Example second lunch")).body.recipe.id;
  const cases: [object, number, string][] = [
    [{ recipe_id: second }, 409, "recipe_not_approved"],
    [{ recipe_id: 9999 }, 404, "recipe_not_found"],
    [{ week_revision: 5 }, 409, "stale_revision"],
    [{ week_revision: undefined }, 400, "week_revision_required"],
    [{ week_start: "2026-02-01" }, 404, "week_not_found"],
    [{ position: 9 }, 400, "slot_not_found"],
    [{ template_id: 9999 }, 400, "slot_not_found"],
    [{ position: 1 }, 409, "recipe_slot_mismatch"],
    [{ containers: 13 }, 400, "invalid_request"],
    [{ containers: 2.5 }, 400, "invalid_request"],
  ];
  for (const [change, status, code] of cases)
    assert.deepEqual(await batch(change), refused(status, code), code);
  // One step of each input is 130 kcal, over a 30 kcal container.
  await json(admin, "/api/plan/settings", { kcal_ceiling: 100 });
  assert.deepEqual(await batch(), refused(409, "batch_does_not_fit"));
  await json(admin, "/api/plan/settings", { kcal_ceiling: 2000 });
  setNow("2026-01-12T12:00:00.000Z");
  assert.deepEqual(
    await batch({ week_start: "2026-01-04" }),
    refused(409, "week_closed"),
  );
  assert.deepEqual(written(), before);
  assert.equal(revision(), 1);
});

test("a replay returns the stored batch after the week and recipe moved on; a different body conflicts", async (context) => {
  const { admin, batch, recipe, rice, written, setNow } = await setup(context);
  const mutation_id = crypto.randomUUID();
  const untouched = written();
  const first = await batch({ mutation_id });
  assert.equal(first.status, 201);
  const afterFirst = written();
  assert.deepEqual(afterFirst, [(untouched[0] as number) + 1, 1, 2, 4]);
  const free = await json(admin, "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision: 2,
    free: true,
  });
  assert.equal(free.status, 200);
  assert.equal(
    (
      await json(admin, "/api/recipes", {
        id: recipe,
        revision: 1,
        name: "Example chicken and rice",
        slot: "Lunch",
        containers: 4,
        inputs: [{ food_id: rice, servings: 1 }],
      })
    ).status,
    200,
  );
  // The default week rolls over to the next one.
  setNow("2026-01-06T12:00:00.000Z");
  assert.equal(
    (await json(admin, "/api/plan/weeks", { start: "2026-01-11" })).status,
    201,
  );
  const replay = await batch({ mutation_id });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { ...first.body, created: false });
  assert.deepEqual(written(), afterFirst);
  assert.deepEqual(
    await batch({ mutation_id, containers: 3 }),
    refused(409, "mutation_conflict"),
  );
});

test("a recipe revision, a rename and a label refresh leave the batch, its text and its food unchanged", async (context) => {
  const { admin, database, batch, chicken, rice, recipe } =
    await setup(context);
  const mutation_id = crypto.randomUUID();
  const planned = await batch({ mutation_id });
  const foodRow = () =>
    database
      .prepare("SELECT * FROM foods WHERE id = ?")
      .get(planned.body.batch.food_id);
  const before = foodRow();
  await json(admin, "/api/recipes", {
    id: recipe,
    revision: 1,
    name: "Renamed lunch",
    slot: "Lunch",
    containers: 2,
    inputs: [{ food_id: rice, servings: 8 }],
  });
  await admin.request(`/api/foods/${rice}`, {
    method: "PATCH",
    body: JSON.stringify({ name: "Renamed rice", kcal: 200 }),
  });
  database
    .prepare(
      "UPDATE source_foods SET name = 'Renamed chicken', kcal = 100 WHERE id = ?",
    )
    .run(chicken);
  const replay = await batch({ mutation_id });
  assert.deepEqual(replay.body.batch, planned.body.batch);
  assert.equal(replay.body.batch.recipe_name, "Example chicken and rice");
  assert.deepEqual(
    replay.body.batch.inputs.map(
      (input: { food_name: string }) => input.food_name,
    ),
    ["Example chicken", "Example rice"],
  );
  assert.deepEqual(foodRow(), before);
});

test("a template deleted after planning still deletes", async (context) => {
  const { admin, batch } = await setup(context);
  const { template } = (
    await json(admin, "/api/plan/templates", {
      action: "create",
      name: "Lunch only",
      slots: [{ name: "lunch", start_minute: 0, end_minute: 1440, share: 100 }],
    })
  ).body;
  // The slot name matches the recipe's slot without regard to case.
  assert.equal((await batch({ template_id: template.id })).status, 201);
  const deleted = await json(admin, "/api/plan/templates", {
    action: "delete",
    id: template.id,
  });
  assert.equal(deleted.status, 200);
});

test("a late insert failure rolls the whole batch back", async (context) => {
  const { database, batch, written, revision } = await setup(context);
  const before = written();
  database.exec(
    "CREATE TRIGGER fail_container BEFORE INSERT ON prep_containers BEGIN SELECT RAISE(ABORT, 'example failure'); END",
  );
  assert.equal((await batch()).status, 500);
  assert.deepEqual(written(), before);
  assert.equal(revision(), 1);
});

test("MCP names the failing input of an unusable recipe", async (context) => {
  const users = await setup(context, "access");
  const { admin, rice, recipe, template } = users;
  await admin.request(`/api/foods/${rice}`, {
    method: "PATCH",
    body: JSON.stringify({ protein_g: null }),
  });
  const client = await mcpSession(context, users, admin.user.id);
  const result = await client.callTool({
    name: "plan_batch",
    arguments: {
      mutation_id: crypto.randomUUID(),
      recipe_id: recipe,
      containers: 4,
      template_id: template,
      position: 0,
      week_revision: 1,
    },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]?.text ?? ""),
    { error: { code: "ingredient_protein_unknown", part: 2 } },
  );
});

test("two people keep separate batches, foods and containers, even with one mutation id", async (context) => {
  const users = await setup(context);
  const { member, count, chicken } = users;
  const theirs = await prepare(users, member, chicken);
  const mutation_id = crypto.randomUUID();
  assert.equal((await users.batch({ mutation_id })).status, 201);
  assert.equal((await theirs.batch({ mutation_id })).status, 201);
  // Their recipe is not visible to the other person.
  assert.deepEqual(
    await users.batch({ recipe_id: theirs.recipe, week_revision: 2 }),
    refused(404, "recipe_not_found"),
  );
  for (const [table, expected] of [
    ["prep_batches", 1],
    ["prep_batch_inputs", 2],
    ["prep_containers", 4],
  ] as const)
    for (const person of [users.admin, member])
      assert.equal(
        users.database
          .prepare(`SELECT COUNT(*) FROM ${table} WHERE user_id = ?`)
          .pluck()
          .get(person.user.id),
        expected,
      );
  assert.equal(count("prep_batches"), 2);
});

test("an unset ceiling reads the target when it is ready and refuses when it is not", async (context) => {
  const { admin, database, batch } = await setup(context);
  await json(admin, "/api/plan/settings", { kcal_ceiling: null });
  const ready = await batch();
  assert.equal(ready.status, 201);
  assert.equal(ready.body.batch.nutrition.kcal, 600);
  database.exec("DELETE FROM target_results; DELETE FROM weights");
  assert.deepEqual(
    await batch({ week_revision: 2 }),
    refused(409, "plan_limits_unavailable"),
  );
});

test("a gram input is queued from its stored servings, never converted again", async (context) => {
  const { admin, database, batch, chicken } = await setup(context);
  // A 85 g weight serving, so the stored servings are not grams over 100.
  database
    .prepare(
      "UPDATE source_foods SET serving_size = 85, kcal = 170, protein_g = 20.4 WHERE id = ?",
    )
    .run(chicken);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const owner = admin.user.id;
  const clock = { now: () => new Date("2026-01-03T12:00:00.000Z") };
  createPantryService({ database, config: grocy, ownerId: owner, clock });
  database
    .prepare(
      "INSERT INTO pantry_bindings VALUES (?, 1, 'source_food', ?, 7, 2, 0.5, 'valid', 'token')",
    )
    .run(owner, chicken);
  const stock = createPantryStock({
    config: grocy,
    ownerId: owner,
    clock,
    report: assert.fail,
  });
  const inputs = listPrepBatchInputs(database, {
    user_id: owner,
    batch_id: planned.body.batch.id,
  });
  const gram = inputs.find((input) => input.source_food_id === chicken);
  assert.ok(gram?.grams && gram.servings);
  assert.ok(Math.abs(gram.servings - gram.grams / 100) > 1);
  writeTransaction(database, (scope) =>
    stock.recordBatch(
      scope,
      owner,
      { id: planned.body.batch.id },
      inputs,
      true,
    ),
  );
  assert.deepEqual(
    database
      .prepare("SELECT quantity, reference_kind FROM pantry_requests")
      .all(),
    [{ quantity: gram.servings * 0.5, reference_kind: "source_food" }],
  );
});

test("a batch returns a submitted week to draft, and a replay leaves it submitted", async (context) => {
  const { admin, database, batch } = await setup(context);
  const mutation_id = crypto.randomUUID();
  const first = seedSubmitted(database, admin.user.id, "2026-01-04");
  assert.equal((await batch({ mutation_id, week_revision: 1 })).status, 201);
  await assertReturnedToDraft(database, admin, first);
  const second = seedSubmitted(database, admin.user.id, "2026-01-04");
  assert.equal((await batch({ mutation_id, week_revision: 1 })).status, 200);
  assert.equal(weekRow(database, second.weekId).state, "submitted");
  assert.equal(questionRow(database, second.questionId).status, "open");
});
