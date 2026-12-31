import assert from "node:assert/strict";
import { roundedAmount } from "@tare/nutrition";
import { gramStep, servingStep } from "../src/prep/amounts.ts";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { unmarkedStepsAtScale } from "../src/recipes/method.ts";
import type { RecipeInputValue } from "../src/recipes/nutrition.ts";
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

test("invalid step markers name the step for both recipe operations", async (context) => {
  const users = await batchSetup(context, "access");
  const steps = ["Prepare the bowl.", "Add {1/0 cups} rice."];
  const set = await json(users.admin, "/api/recipes/method", {
    id: users.recipe,
    revision: 1,
    steps,
  });
  assert.deepEqual(set.body.error, { code: "invalid_step", part: 2 });
  assert.equal(set.status, 400);
  const client = await mcpSession(context, users, users.admin.user.id);
  const reply = await client.callTool({
    name: "set_recipe_method",
    arguments: { id: users.recipe, revision: 1, steps },
  });
  assert.equal(reply.isError, true);
  const message = (reply.content as { text: string }[])[0];
  assert.ok(message);
  assert.deepEqual(JSON.parse(message.text), {
    error: { code: "invalid_step", part: 2 },
  });
  const saved = await json(users.admin, "/api/recipes", {
    name: "Example bowl",
    slot: "Lunch",
    containers: 2,
    inputs: [{ food_id: users.rice, servings: 2 }],
    steps,
  });
  assert.deepEqual(saved.body.error, { code: "invalid_step", part: 2 });
  assert.equal(saved.status, 400);
  const saveReply = await client.callTool({
    name: "save_recipe",
    arguments: {
      name: "Example bowl",
      slot: "Lunch",
      containers: 2,
      inputs: [{ food_id: users.rice, servings: 2 }],
      steps,
    },
  });
  assert.equal(saveReply.isError, true);
  const saveMessage = (saveReply.content as { text: string }[])[0];
  assert.ok(saveMessage);
  assert.deepEqual(JSON.parse(saveMessage.text), {
    error: { code: "invalid_step", part: 2 },
  });
});

test("markers on an approved recipe remain on the recipe and render for its batch", async (context) => {
  const users = await batchSetup(context, "access");
  await users.batch();
  const steps = ["Add {1 1/2 cups} rice."];
  const result = await json(users.admin, "/api/recipes/method", {
    id: users.recipe,
    revision: 1,
    steps,
  });
  assert.equal(result.body.recipe.state, "approved");
  assert.deepEqual(result.body.recipe.steps, steps);
  const week = await json(users.admin, "/api/plan/week-view/2026-01-04");
  assert.equal(week.body.batches[0].steps[0], "Add 1 2/3 cups rice.");
});

test("unmarked steps flag a scaled batch with unchanged inputs", async (context) => {
  const users = await batchSetup(context, "access");
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  assert.notEqual(planned.body.batch.scale, 1);
  await json(users.admin, "/api/recipes/method", {
    id: users.recipe,
    revision: 1,
    steps: ["Stir."],
  });
  const week = await json(users.admin, "/api/plan/week-view/2026-01-04");
  const batch = week.body.batches[0];
  assert.deepEqual(
    [batch.steps, batch.original_size_steps, batch.recipe_changed],
    [["Stir."], true, false],
  );
});

test("batch steps follow close recipe inputs, including zero-calorie water", async (context) => {
  const users = await batchSetup(context, "access");
  const water = insertSourceFood(users.database, {
    source: "usda",
    source_key: "example-water",
    brand: null,
    name: "Example water",
    serving_size: 100,
    serving_unit: "g",
    kcal: 0,
    protein_g: 0,
    carbs_g: 0,
    fat_g: 0,
    fiber_g: 0,
    provenance: "verified",
    fetched_at: "2026-01-01T00:00:00.000Z",
  });
  assert.ok(water);
  const chicken = { source_food_id: users.chicken, grams: 830 };
  const rice = { food_id: users.rice, servings: 4.5 };
  const waterInput = { source_food_id: water.id, grams: 1000 };
  const inputs = [chicken, rice, waterInput];
  const save = (revision: number, changedInputs: readonly RecipeInputValue[]) =>
    json(users.admin, "/api/recipes", {
      id: users.recipe,
      revision,
      name: "Example chicken and rice",
      slot: "Lunch",
      containers: 4,
      inputs: changedInputs,
      steps: ["Add {1 1/2 cups} rice."],
    });
  assert.equal((await save(1, inputs)).status, 200);
  const [question] = (await json(users.admin, "/api/questions")).body.questions;
  assert.equal(
    (
      await json(users.admin, "/api/questions/answer", {
        id: question.id,
        answer: { action: "approve" },
      })
    ).status,
    200,
  );
  const planned = await users.batch();
  assert.equal(planned.status, 201);
  assert.equal(
    (
      await json(users.admin, "/api/recipes/method", {
        id: users.recipe,
        revision: 2,
        steps: ["Add {1 1/2 cups} rice."],
      })
    ).status,
    200,
  );
  const read = async () =>
    (await json(users.admin, "/api/plan/week-view/2026-01-04")).body.batches[0];
  const same = await read();
  assert.equal(
    (await save(3, [chicken, rice, { source_food_id: water.id, grams: 2000 }]))
      .status,
    200,
  );
  const changedWater = await read();
  assert.equal(
    (
      await save(4, [
        { source_food_id: users.chicken, grams: 865 },
        rice,
        waterInput,
      ])
    ).status,
    200,
  );
  const closeAmount = await read();
  assert.equal(
    (
      await save(5, [
        { source_food_id: users.chicken, grams: 1660 },
        rice,
        waterInput,
      ])
    ).status,
    200,
  );
  const doubled = await read();
  assert.equal(
    (
      await save(6, [
        chicken,
        { source_food_id: water.id, servings: 4.5 },
        waterInput,
      ])
    ).status,
    200,
  );
  const swapped = await read();
  assert.deepEqual(
    [same, changedWater, closeAmount, doubled, swapped].map((batch) => [
      batch.steps[0],
      batch.recipe_changed,
    ]),
    [
      ["Add 1 2/3 cups rice.", false],
      ["Add 1 2/3 cups rice.", false],
      ["Add 1 2/3 cups rice.", false],
      ["Add 1 1/2 cups rice.", true],
      ["Add 1 1/2 cups rice.", true],
    ],
  );
});

test("batch comparison reproduces planner rounding and catches a doubled serving", async (context) => {
  const users = await batchSetup(context, "access");
  const save = async (revision: number, servings: number) => {
    const saved = await json(users.admin, "/api/recipes", {
      id: users.recipe,
      revision,
      name: "Example chicken and rice",
      slot: "Lunch",
      containers: 4,
      inputs: [
        { source_food_id: users.chicken, grams: 830 },
        { food_id: users.rice, servings },
      ],
      steps: ["Add {8 cups} rice."],
    });
    assert.equal(saved.status, 200);
    const [question] = (await json(users.admin, "/api/questions")).body
      .questions;
    assert.equal(
      (
        await json(users.admin, "/api/questions/answer", {
          id: question.id,
          answer: { action: "approve" },
        })
      ).status,
      200,
    );
  };
  const readBatch = async (id: number) =>
    (
      await json(users.admin, "/api/plan/week-view/2026-01-04")
    ).body.batches.find((batch: { id: number }) => batch.id === id);
  const measure = async (
    containers: number,
    weekRevision: number,
    baseServings: number,
  ) => {
    const planned = await users.batch({
      containers,
      week_revision: weekRevision,
    });
    assert.equal(planned.status, 201);
    const batch = await readBatch(planned.body.batch.id);
    return {
      id: batch.id,
      scale: planned.body.batch.scale,
      chicken: planned.body.batch.inputs[0].grams,
      rice: planned.body.batch.inputs[1].servings,
      recomputed: [
        roundedAmount(830, gramStep, planned.body.batch.scale),
        roundedAmount(
          baseServings,
          servingStep(0.25),
          planned.body.batch.scale,
        ),
      ],
      changed: batch.recipe_changed,
      step: batch.steps[0],
    };
  };
  const method = await json(users.admin, "/api/recipes/method", {
    id: users.recipe,
    revision: 1,
    steps: ["Add {8 cups} rice."],
  });
  assert.equal(method.status, 200);
  const threeContainers = await measure(3, 1, 4.5);
  await save(2, 4);
  const fourContainers = await measure(4, 2, 4);
  await save(3, 1);
  const oneServing = await measure(4, 3, 1);
  await save(4, 2);
  const edited = await readBatch(oneServing.id);
  assert.deepEqual(threeContainers.recomputed, [
    threeContainers.chicken,
    threeContainers.rice,
  ]);
  assert.deepEqual(fourContainers.recomputed, [
    fourContainers.chicken,
    fourContainers.rice,
  ]);
  assert.deepEqual(oneServing.recomputed, [
    oneServing.chicken,
    oneServing.rice,
  ]);
  assert.deepEqual(
    [
      threeContainers.rice,
      threeContainers.changed,
      threeContainers.step,
      fourContainers.rice,
      fourContainers.changed,
      fourContainers.step,
      oneServing.rice,
      oneServing.changed,
      oneServing.step,
      edited.recipe_changed,
      edited.steps[0],
    ],
    [
      4,
      false,
      "Add 6 1/3 cups rice.",
      4,
      false,
      "Add 9 cups rice.",
      1,
      false,
      "Add 11 cups rice.",
      true,
      "Add 8 cups rice.",
    ],
  );
});

test("unmarked steps need no original-size note at scale 1", () => {
  assert.equal(unmarkedStepsAtScale(["Stir."], 1), false);
  assert.equal(unmarkedStepsAtScale(["Stir."], 1.2), true);
});
