import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;
type Person = Setup["admin"];

const lunchAndDinner = [
  { name: "Lunch", start_minute: 0, end_minute: 720, share: 30 },
  { name: "Dinner", start_minute: 720, end_minute: 1440, share: 70 },
];

async function createFood(
  person: Person,
  name: string,
  serving_size: number,
  serving_unit: string,
  kcal: number,
  protein_g: number,
) {
  const saved = await json(person, "/api/foods", {
    mutation_id: crypto.randomUUID(),
    name,
    serving_size,
    serving_unit,
    kcal,
    protein_g,
    provenance: "label",
    source: "Example label",
  });
  assert.equal(saved.status, 201);
  return saved.body.food.id as number;
}

/** A lunch week starting 2026-01-04 with a 2000 kcal ceiling, so the lunch slot caps a container at 600. */
async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC", lunchAndDinner);
  users.setNow("2026-01-03T12:00:00.000Z");
  const { admin } = users;
  assert.equal(
    (await json(admin, "/api/plan/settings", { kcal_ceiling: 2000 })).status,
    200,
  );
  assert.equal(
    (await json(admin, "/api/plan/weeks", { start: "2026-01-04" })).status,
    201,
  );
  const template = users.database
    .prepare("SELECT id FROM day_templates WHERE user_id = ?")
    .pluck()
    .get(admin.user.id) as number;
  // 4.5 rice servings at 120 kcal plus 830 g chicken at 200 kcal per 100 g: 2200 kcal at base.
  const rice = await createFood(admin, "Example rice", 0.25, "cup dry", 120, 2);
  const chicken = await createFood(admin, "Example chicken", 100, "g", 200, 24);
  const saved = await json(admin, "/api/recipes", {
    name: "Example chicken and rice",
    slot: "Lunch",
    containers: 4,
    inputs: [
      { food_id: chicken, grams: 830, note: "thighs, raw" },
      { food_id: rice, servings: 4.5 },
    ],
  });
  assert.equal(saved.status, 201);
  const recipe = saved.body.recipe.id as number;
  const [question] = (await json(admin, "/api/questions")).body.questions;
  const answered = await json(admin, "/api/questions/answer", {
    id: question.id,
    answer: { action: "approve" },
  });
  assert.equal(answered.status, 200);
  const batch = (body: object = {}) =>
    json(admin, "/api/plan/batch", {
      mutation_id: crypto.randomUUID(),
      recipe_id: recipe,
      containers: 4,
      template_id: template,
      position: 0,
      week_revision: 1,
      ...body,
    });
  const count = (table: string) =>
    users.database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  return { ...users, rice, chicken, recipe, template, batch, count };
}

test("a batch that fits is planned with the spec amounts, one food, four containers and one revision", async (context) => {
  const { admin, database, batch, count } = await setup(context);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const { body } = planned;
  assert.equal(body.created, true);
  assert.equal(body.week_start, "2026-01-04");
  assert.equal(body.week_revision, 2);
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
      "SELECT serving_size, serving_unit, kcal, protein_g, source FROM foods WHERE id = ? AND user_id = ?",
    )
    .get(body.batch.food_id, admin.user.id);
  assert.deepEqual(food, {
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
  const week = await json(admin, "/api/plan/weeks/2026-01-04");
  assert.equal(week.body.week.revision, 2);
});
