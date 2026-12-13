import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;
type Person = Setup["admin"];
interface Recipe {
  id: number;
  revision: number;
  state: string;
  change_note: string | null;
}

async function pantry(person: Person) {
  const saved = await json(person, "/api/foods", {
    mutation_id: crypto.randomUUID(),
    name: "Example rice",
    serving_size: 100,
    serving_unit: "g",
    kcal: 130,
    protein_g: 3,
    provenance: "label",
    source: "Example label",
  });
  assert.equal(saved.status, 201);
  return saved.body.food.id as number;
}

async function save(person: Person, food: number, name: string, extra = {}) {
  const saved = await json(person, "/api/recipes", {
    name,
    slot: "Lunch",
    containers: 4,
    inputs: [{ food_id: food, grams: 400, note: "in the rice cooker" }],
    ...extra,
  });
  assert.ok(saved.status === 200 || saved.status === 201);
  return saved.body.recipe as Recipe;
}

async function open(person: Person, kind?: string) {
  const { body } = await json(person, "/api/questions");
  return (
    body.questions as { id: number; kind: string; subject_ref: string }[]
  ).filter((question) => kind === undefined || question.kind === kind);
}

async function firstOpen(person: Person, kind?: string) {
  const [question] = await open(person, kind);
  assert.ok(question);
  return question;
}

const answer = (person: Person, id: number, value: unknown) =>
  json(person, "/api/questions/answer", { id, answer: value });
const approve = { action: "approve" };

async function recipeNamed(person: Person, name: string) {
  const { body } = await json(person, "/api/recipes");
  return (body.recipes as (Recipe & { name: string })[]).find(
    (recipe) => recipe.name === name,
  ) as Recipe;
}

async function approveNew(person: Person, food: number, name: string) {
  const recipe = await save(person, food, name);
  const question = await firstOpen(person, "recipe_draft");
  assert.equal(question?.subject_ref, String(recipe.id));
  assert.equal((await answer(person, question.id, approve)).status, 200);
  return recipe;
}

async function withCount(context: TestContext, count: number) {
  const setup = await twoUsers(context, "access");
  const food = await pantry(setup.admin);
  const settings = await json(setup.admin, "/api/plan/settings", {
    graduation_count: count,
  });
  assert.equal(settings.status, 200);
  return { setup, food };
}

test("a saved draft raises one question with the recipe, and a revision replaces it", async (context) => {
  const setup = await twoUsers(context, "access");
  const food = await pantry(setup.admin);
  const recipe = await save(setup.admin, food, "Example lunch");
  assert.equal((await open(setup.admin)).length, 1);
  const question = await firstOpen(setup.admin);
  assert.equal(question.kind, "recipe_draft");
  const listed = (await json(setup.admin, "/api/questions")).body.questions[0];
  assert.deepEqual(listed.answer_schema.details, [
    "Lunch, 4 containers",
    "400 g Example rice (in the rice cooker)",
    "Per container: 130 kcal, 3 g protein",
  ]);
  await save(setup.admin, food, "Example lunch", {
    id: recipe.id,
    revision: recipe.revision,
  });
  const after = await open(setup.admin);
  assert.equal(after.length, 1);
  assert.notEqual(after[0]?.id, question.id);
});

test("Approve approves; Change keeps a draft with the note until the next revision", async (context) => {
  const setup = await twoUsers(context, "access");
  const food = await pantry(setup.admin);
  const recipe = await save(setup.admin, food, "Example lunch");
  const first = await firstOpen(setup.admin);
  for (const note of ["", "   ", "x".repeat(501)])
    assert.equal(
      (await answer(setup.admin, first.id, { action: "change", note })).status,
      400,
    );
  assert.equal(
    (
      await answer(setup.admin, first.id, {
        action: "change",
        note: "no cilantro",
      })
    ).status,
    200,
  );
  const changed = await recipeNamed(setup.admin, "Example lunch");
  assert.equal(changed.state, "draft");
  assert.equal(changed.change_note, "no cilantro");
  assert.equal((await open(setup.admin)).length, 0);
  await save(setup.admin, food, "Example lunch", {
    id: recipe.id,
    revision: changed.revision,
  });
  const revised = await recipeNamed(setup.admin, "Example lunch");
  assert.equal(revised.change_note, null);
  const second = await firstOpen(setup.admin, "recipe_draft");
  assert.equal((await answer(setup.admin, second.id, approve)).status, 200);
  assert.equal(
    (await recipeNamed(setup.admin, "Example lunch")).state,
    "approved",
  );
});

test("revising an approved recipe returns it to draft with a question", async (context) => {
  const setup = await twoUsers(context, "access");
  const food = await pantry(setup.admin);
  const recipe = await approveNew(setup.admin, food, "Example lunch");
  const approved = await recipeNamed(setup.admin, "Example lunch");
  assert.equal(approved.state, "approved");
  await save(setup.admin, food, "Example lunch", {
    id: recipe.id,
    revision: approved.revision,
  });
  assert.equal(
    (await recipeNamed(setup.admin, "Example lunch")).state,
    "draft",
  );
  assert.equal((await open(setup.admin, "recipe_draft")).length, 1);
});

test("after N first-answer approvals a new recipe joins approved with a notice", async (context) => {
  const { setup, food } = await withCount(context, 2);
  await approveNew(setup.admin, food, "Example one");
  await approveNew(setup.admin, food, "Example two");
  const joined = await save(setup.admin, food, "Example three");
  assert.equal(joined.state, "approved");
  assert.deepEqual(
    (await open(setup.admin)).map((question) => question.kind),
    ["recipe_joined"],
  );
  assert.equal(
    (await save(setup.admin, food, "Example four")).state,
    "approved",
  );
});

test("a Change resets the count", async (context) => {
  const { setup, food } = await withCount(context, 2);
  await approveNew(setup.admin, food, "Example one");
  await save(setup.admin, food, "Example two");
  const question = await firstOpen(setup.admin);
  await answer(setup.admin, question.id, {
    action: "change",
    note: "less rice",
  });
  assert.equal((await save(setup.admin, food, "Example three")).state, "draft");
  assert.equal((await open(setup.admin, "recipe_draft")).length, 1);
});

test("a superseded question neither counts nor resets the count", async (context) => {
  const { setup, food } = await withCount(context, 2);
  const original = await save(setup.admin, food, "Example one");
  await save(setup.admin, food, "Example one", {
    id: original.id,
    revision: original.revision,
  });
  const current = await firstOpen(setup.admin);
  await answer(setup.admin, current.id, approve);
  assert.equal((await save(setup.admin, food, "Example two")).state, "draft");
  const second = await firstOpen(setup.admin);
  await answer(setup.admin, second.id, approve);
  assert.equal(
    (await save(setup.admin, food, "Example three")).state,
    "approved",
  );
});

test("approving an unchanged revision after graduation keeps the person graduated", async (context) => {
  const { setup, food } = await withCount(context, 1);
  const first = await approveNew(setup.admin, food, "Example one");
  const current = await recipeNamed(setup.admin, "Example one");
  await save(setup.admin, food, "Example one", {
    id: first.id,
    revision: current.revision,
  });
  const revision = await firstOpen(setup.admin, "recipe_draft");
  assert.equal((await answer(setup.admin, revision.id, approve)).status, 200);
  assert.equal(
    (await save(setup.admin, food, "Example two")).state,
    "approved",
  );
});

test("a revision of a joined recipe does not count as a first answer", async (context) => {
  const { setup, food } = await withCount(context, 1);
  const first = await approveNew(setup.admin, food, "Example one");
  const joined = await save(setup.admin, food, "Example two");
  assert.equal(joined.state, "approved");
  const one = await recipeNamed(setup.admin, "Example one");
  await save(setup.admin, food, "Example one", {
    id: first.id,
    revision: one.revision,
  });
  const change = await firstOpen(setup.admin, "recipe_draft");
  await answer(setup.admin, change.id, { action: "change", note: "less rice" });
  const two = await recipeNamed(setup.admin, "Example two");
  await save(setup.admin, food, "Example two", {
    id: joined.id,
    revision: two.revision,
  });
  const revision = await firstOpen(setup.admin, "recipe_draft");
  await answer(setup.admin, revision.id, approve);
  assert.equal((await save(setup.admin, food, "Example three")).state, "draft");
});

test("Keep leaves a joined recipe; Drop changes only that recipe", async (context) => {
  const { setup, food } = await withCount(context, 1);
  await approveNew(setup.admin, food, "Example one");
  await save(setup.admin, food, "Example two");
  await save(setup.admin, food, "Example three");
  const notices = await open(setup.admin, "recipe_joined");
  const [keep, drop] = notices;
  assert.ok(keep && drop);
  const before = await recipeNamed(setup.admin, "Example one");
  assert.equal(
    (await answer(setup.admin, keep.id, { action: "keep" })).status,
    200,
  );
  assert.equal(
    (await answer(setup.admin, drop.id, { action: "drop" })).status,
    200,
  );
  const states = Object.fromEntries(
    (await json(setup.admin, "/api/recipes")).body.recipes.map(
      (recipe: { name: string; state: string }) => [recipe.name, recipe.state],
    ),
  );
  assert.deepEqual(states, {
    "Example one": before.state,
    "Example two": "approved",
    "Example three": "dropped",
  });
});

test("dropping closes the open question and restoring brings it back", async (context) => {
  const { setup, food } = await withCount(context, 1);
  const recipe = await save(setup.admin, food, "Example lunch");
  const dropped = await json(setup.admin, "/api/recipes/drop", {
    id: recipe.id,
    revision: recipe.revision,
  });
  assert.equal((await open(setup.admin)).length, 0);
  const restored = await json(setup.admin, "/api/recipes/restore", {
    id: recipe.id,
    revision: dropped.body.recipe.revision,
  });
  assert.equal(restored.body.recipe.state, "draft");
  const draft = await firstOpen(setup.admin, "recipe_draft");
  await answer(setup.admin, draft.id, approve);
  const joined = await save(setup.admin, food, "Example joined");
  assert.equal(joined.state, "approved");
  const gone = await json(setup.admin, "/api/recipes/drop", {
    id: joined.id,
    revision: joined.revision,
  });
  assert.equal((await open(setup.admin)).length, 0);
  const back = await json(setup.admin, "/api/recipes/restore", {
    id: joined.id,
    revision: gone.body.recipe.revision,
  });
  assert.equal(back.body.recipe.state, "approved");
  assert.equal((await open(setup.admin, "recipe_joined")).length, 1);
  const restore = async (name: string) => {
    const current = await recipeNamed(setup.admin, name);
    assert.equal(current.state, "dropped");
    return json(setup.admin, "/api/recipes/restore", {
      id: current.id,
      revision: current.revision,
    });
  };
  const notices = async (name: string) => {
    const { id } = await recipeNamed(setup.admin, name);
    return (await open(setup.admin, "recipe_joined")).filter(
      (question) => question.subject_ref === String(id),
    );
  };
  await save(setup.admin, food, "Example second");
  const [second] = await notices("Example second");
  assert.ok(second);
  await answer(setup.admin, second.id, { action: "drop" });
  assert.equal((await restore("Example second")).status, 200);
  assert.equal((await notices("Example second")).length, 1);

  const [kept] = await notices("Example joined");
  assert.ok(kept);
  await answer(setup.admin, kept.id, { action: "keep" });
  const current = await recipeNamed(setup.admin, "Example joined");
  await json(setup.admin, "/api/recipes/drop", {
    id: current.id,
    revision: current.revision,
  });
  assert.equal((await restore("Example joined")).body.recipe.state, "approved");
  assert.equal((await notices("Example joined")).length, 0);
});

test("an agent token cannot answer either kind", async (context) => {
  const { setup, food } = await withCount(context, 1);
  await approveNew(setup.admin, food, "Example one");
  assert.equal(
    (await save(setup.admin, food, "Example two")).state,
    "approved",
  );
  const clientId = "example-recipe-agent";
  insertAgentToken(setup.database, {
    client_id: clientId,
    user_id: setup.admin.user.id,
    name: "Example",
    created_at: auth.issuedAt.toISOString(),
  });
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: clientId }),
  );
  const agent = (path: string, init: RequestInit) =>
    setup.app.request(path, { ...init, headers });
  await json(setup.admin, "/api/plan/settings", { graduation_count: 5 });
  assert.equal((await save(setup.admin, food, "Example three")).state, "draft");
  for (const question of await open(setup.admin)) {
    const response = await agent("/api/questions/answer", {
      method: "POST",
      body: JSON.stringify({
        id: question.id,
        answer: question.kind === "recipe_draft" ? approve : { action: "keep" },
      }),
    });
    await auth.rejection(response, 403, "person_only");
  }
  assert.deepEqual(
    (await open(setup.admin)).map(({ kind }) => kind),
    ["recipe_joined", "recipe_draft"],
  );
});

test("a second person's recipe questions and approvals stay separate", async (context) => {
  const { setup, food } = await withCount(context, 1);
  const memberFood = await pantry(setup.member);
  await approveNew(setup.member, memberFood, "Example lunch");
  assert.equal((await open(setup.admin)).length, 0);
  assert.equal((await save(setup.admin, food, "Example lunch")).state, "draft");
  const question = await firstOpen(setup.admin);
  assert.equal((await answer(setup.member, question.id, approve)).status, 404);
  assert.equal((await open(setup.admin)).length, 1);
});
