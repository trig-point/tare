import assert from "node:assert/strict";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { setup as batchSetup } from "./support/prep-batch.ts";

const method = {
  source_url: "https://recipes.example.com/rice",
  source_name: "Example Kitchen",
  source_changes: "Less oil",
  steps: ["Cook the rice.", "Brown the chicken."],
};
const fieldsOf = (value: Record<string, unknown>) =>
  Object.fromEntries(
    Object.keys(method).map((name) => [name, value[name] ?? null]),
  );
const empty = fieldsOf({});

test("steps set on an approved recipe keep it approved and reach a planned batch", async (context) => {
  const users = await batchSetup(context, "access");
  const { admin, member, recipe: id } = users;
  assert.equal((await users.batch()).status, 201);
  const set = (person: typeof admin, body: object) =>
    json(person, "/api/recipes/method", { id, revision: 1, ...body });

  assert.equal((await set(member, method)).status, 404);
  assert.equal((await json(member, "/api/recipes")).body.recipes.length, 0);
  for (const source_url of ["http://example.com", "javascript:alert(1)"])
    assert.equal((await set(admin, { source_url })).status, 400);
  assert.equal((await set(admin, { steps: [] })).status, 400);

  const client = await mcpSession(context, users, admin.user.id);
  const result = await client.callTool({
    name: "set_recipe_method",
    arguments: { id, revision: 1, ...method },
  });
  const { recipe } = result.structuredContent as {
    recipe: Record<string, unknown>;
  };
  assert.deepEqual(fieldsOf(recipe), method);
  assert.deepEqual([recipe.state, recipe.revision], ["approved", 2]);
  assert.equal((await json(admin, "/api/questions")).body.questions.length, 0);
  assert.equal((await set(admin, method)).body.error.code, "stale_revision");
  const week = await json(admin, "/api/plan/week-view/2026-01-04");
  assert.deepEqual(fieldsOf(week.body.batches[0]), method);

  await json(admin, "/api/recipes/drop", { id, revision: 2 });
  assert.equal(
    (await set(admin, { revision: 3 })).body.error.code,
    "recipe_dropped",
  );
});

test("an open question survives new steps and a save keeps or clears them", async (context) => {
  const users = await batchSetup(context, "access");
  const { admin, rice } = users;
  const input = {
    name: "Example bowl",
    slot: "Lunch",
    containers: 2,
    inputs: [{ food_id: rice, servings: 2 }],
  };
  const created = await json(admin, "/api/recipes", { ...input, ...method });
  const { id } = created.body.recipe;
  const [question] = (await json(admin, "/api/questions")).body.questions;
  assert.deepEqual(question.answer_schema.method, method);

  const changed = { ...method, steps: ["Steam the rice."] };
  await json(admin, "/api/recipes/method", {
    id,
    revision: 1,
    steps: changed.steps,
  });
  const [kept] = (await json(admin, "/api/questions")).body.questions;
  assert.equal(kept.id, question.id);
  assert.deepEqual(kept.answer_schema.method, changed);
  const answered = await json(admin, "/api/questions/answer", {
    id: question.id,
    answer: { action: "approve" },
  });
  assert.equal(answered.status, 200);

  const resave = async (revision: number, extra: object) =>
    (await json(admin, "/api/recipes", { ...input, id, revision, ...extra }))
      .body.recipe;
  const left = await resave(2, {});
  assert.deepEqual(fieldsOf(left), changed);
  const cleared = await resave(3, empty);
  assert.deepEqual(fieldsOf(cleared), empty);
});

test("a recipe waiting on a change note refuses new steps", async (context) => {
  const users = await batchSetup(context, "access");
  const { admin, draft } = users;
  const { id } = (await draft("Example bowl")).body.recipe;
  const [question] = (await json(admin, "/api/questions")).body.questions;
  await json(admin, "/api/questions/answer", {
    id: question.id,
    answer: { action: "change", note: "Less rice" },
  });
  const before = (await json(admin, "/api/recipes")).body;
  const refused = await json(admin, "/api/recipes/method", {
    id,
    revision: 1,
    ...method,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "recipe_change_requested");
  assert.deepEqual((await json(admin, "/api/recipes")).body, before);
});
