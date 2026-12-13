import assert from "node:assert/strict";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { servingsText } from "../src/recipes/amount-text.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;

async function createFood(
  person: Setup["admin"],
  name: string,
  serving_size: number,
  serving_unit: string,
  kcal: number,
  protein_g: number | null,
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

async function pantry(setup: Setup) {
  const rice = await createFood(
    setup.admin,
    "Example rice",
    0.25,
    "cup dry",
    160,
    3,
  );
  const beans = await createFood(
    setup.admin,
    "Example beans",
    100,
    "g",
    120,
    8,
  );
  const soup = await createFood(setup.admin, "Example soup", 1, "can", 200, 9);
  const chicken = insertSourceFood(setup.database, {
    source: "usda",
    source_key: "example-chicken",
    brand: null,
    name: "Example chicken thighs",
    serving_size: 100,
    serving_unit: "g",
    kcal: 165,
    protein_g: 31,
    carbs_g: 0,
    fat_g: 4,
    fiber_g: 0,
    provenance: "verified",
    fetched_at: "2026-01-01T12:00:00.000Z",
  });
  assert.ok(chicken);
  return { rice, beans, soup, chicken: chicken.id };
}

const lunch = (inputs: unknown[], extra: object = {}) => ({
  name: "Example chicken and rice",
  slot: "Lunch",
  containers: 4,
  inputs,
  ...extra,
});

test("rice labeled per 1/4 cup reads as cups and contributes its servings", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const saved = await json(
    setup.admin,
    "/api/recipes",
    lunch([
      { source_food_id: foods.chicken, grams: 900, note: "thighs, raw" },
      { food_id: foods.rice, servings: 4 },
    ]),
  );
  assert.equal(saved.status, 201);
  const { recipe } = saved.body;
  assert.equal(recipe.state, "draft");
  assert.equal(recipe.revision, 1);
  assert.deepEqual(
    recipe.inputs.map((input: { amount: string }) => input.amount),
    ["900 g", "1 cup dry"],
  );
  // A label's own "(45 g)" is dropped, and a tiny amount never reads 0.
  assert.deepEqual(
    [
      servingsText(4, {
        dimension: "count",
        amount: 0.25,
        unit: "cup dry (45 g)",
      }),
      servingsText(0.0025, { dimension: "volume", amount: 1, unit: "l" }),
      servingsText(1, { dimension: "count", amount: 1, unit: "slice (large)" }),
    ],
    ["1 cup dry", "0.0025 l", "1 slice (large)"],
  );
  // 9 servings of chicken (165 kcal, 31 g) plus 4 of rice (160 kcal, 3 g); the rice
  // label has no carbs, fat or fiber, so those totals stay unknown.
  assert.deepEqual(recipe.nutrition.total, {
    kcal: 2125,
    protein_g: 291,
    carbs_g: null,
    fat_g: null,
    fiber_g: null,
  });
  assert.equal(recipe.nutrition.per_container.kcal, 531.25);
  assert.deepEqual(await json(setup.admin, "/api/recipes"), {
    status: 200,
    body: { recipes: [recipe] },
  });
});

test("an input the labels cannot price is refused by position and nothing is saved", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const noProtein = await createFood(
    setup.admin,
    "Example oil",
    1,
    "g",
    9,
    null,
  );
  for (const [bad, code] of [
    [{ food_id: foods.soup, grams: 300 }, "dimension_mismatch"],
    [{ food_id: noProtein, grams: 10 }, "ingredient_protein_unknown"],
  ] as const) {
    const refused = await json(
      setup.admin,
      "/api/recipes",
      lunch([{ food_id: foods.beans, grams: 200 }, bad]),
    );
    assert.deepEqual(refused, {
      status: 400,
      body: { error: { code, part: 2 } },
    });
  }
  assert.deepEqual(
    setup.database.prepare("SELECT count(*) AS count FROM recipes").get(),
    { count: 0 },
  );
});

test("recipe nutrition equals the batch food arithmetic for the same ingredients", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const lentils = await json(setup.admin, "/api/foods", {
    mutation_id: crypto.randomUUID(),
    name: "Example lentils",
    serving_size: 100,
    serving_unit: "g",
    kcal: 116,
    protein_g: 9,
    carbs_g: 20,
    fat_g: 0.4,
    fiber_g: 8,
    provenance: "label",
    source: "Example label",
  });
  const ingredients = [
    { source_food_id: foods.chicken, grams: 450 },
    { food_id: lentils.body.food.id, grams: 275 },
  ];
  const batch = await json(setup.admin, "/api/foods/batch", {
    mutation_id: crypto.randomUUID(),
    name: "Example batch",
    cooked_grams: 600,
    ingredients,
  });
  assert.equal(batch.status, 201);
  const saved = await json(setup.admin, "/api/recipes", lunch(ingredients));
  const { total } = saved.body.recipe.nutrition;
  for (const key of [
    "kcal",
    "protein_g",
    "carbs_g",
    "fat_g",
    "fiber_g",
  ] as const) {
    assert.notEqual(total[key], null);
    assert.ok(Math.abs(total[key] - (batch.body.food[key] * 600) / 100) < 1e-9);
  }
  // Estimated labels must not read as label values.
  assert.equal(saved.body.recipe.nutrition.provenance, "label");
  setup.database
    .prepare("UPDATE foods SET provenance = 'estimated' WHERE id = ?")
    .run(lentils.body.food.id);
  const listed = (await json(setup.admin, "/api/recipes")).body.recipes[0];
  assert.equal(listed.nutrition.provenance, "estimated");
});

test("a stale revision is rejected for save, drop and restore", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const inputs = [{ food_id: foods.beans, grams: 200 }];
  const first = (
    await json(
      setup.admin,
      "/api/recipes",
      lunch(inputs, { grocy_recipe_id: 7 }),
    )
  ).body.recipe;
  const revised = await json(
    setup.admin,
    "/api/recipes",
    lunch(inputs, { id: first.id, revision: 1, containers: 6 }),
  );
  assert.equal(revised.status, 200);
  assert.equal(revised.body.recipe.revision, 2);
  assert.equal(revised.body.recipe.containers, 6);
  // Omitting the link keeps it; only null clears it.
  assert.equal(revised.body.recipe.grocy_recipe_id, 7);
  const stale = { status: 409, body: { error: { code: "stale_revision" } } };
  assert.deepEqual(
    await json(
      setup.admin,
      "/api/recipes",
      lunch(inputs, { id: first.id, revision: 1 }),
    ),
    stale,
  );
  for (const path of ["/api/recipes/drop", "/api/recipes/restore"])
    assert.deepEqual(
      await json(setup.admin, path, { id: first.id, revision: 1 }),
      stale,
    );
  assert.deepEqual(
    await json(
      setup.admin,
      "/api/recipes",
      lunch(inputs, { name: "EXAMPLE chicken and RICE" }),
    ),
    { status: 409, body: { error: { code: "recipe_name_taken" } } },
  );
});

test("drop and restore return a recipe to the state it had", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const inputs = [{ food_id: foods.beans, grams: 200 }];
  const { recipe } = (await json(setup.admin, "/api/recipes", lunch(inputs)))
    .body;
  const dropped = await json(setup.admin, "/api/recipes/drop", {
    id: recipe.id,
    revision: 1,
  });
  assert.equal(dropped.body.recipe.state, "dropped");
  assert.equal(dropped.body.recipe.revision, 2);
  assert.deepEqual(
    await json(
      setup.admin,
      "/api/recipes",
      lunch(inputs, { id: recipe.id, revision: 2 }),
    ),
    { status: 409, body: { error: { code: "recipe_dropped" } } },
  );
  assert.deepEqual(
    await json(setup.admin, "/api/recipes/drop", {
      id: recipe.id,
      revision: 2,
    }),
    { status: 409, body: { error: { code: "recipe_dropped" } } },
  );
  const restored = await json(setup.admin, "/api/recipes/restore", {
    id: recipe.id,
    revision: 2,
  });
  assert.equal(restored.body.recipe.state, "draft");
  assert.deepEqual(
    await json(setup.admin, "/api/recipes/restore", {
      id: recipe.id,
      revision: 3,
    }),
    { status: 409, body: { error: { code: "recipe_not_dropped" } } },
  );

  // An approved recipe comes back approved, and a new revision sends it back to draft.
  setup.database.prepare("UPDATE recipes SET state = 'approved'").run();
  await json(setup.admin, "/api/recipes/drop", { id: recipe.id, revision: 3 });
  const back = await json(setup.admin, "/api/recipes/restore", {
    id: recipe.id,
    revision: 4,
  });
  assert.equal(back.body.recipe.state, "approved");
  const revised = await json(
    setup.admin,
    "/api/recipes",
    lunch(inputs, { id: recipe.id, revision: 5 }),
  );
  assert.equal(revised.body.recipe.state, "draft");
});

test("another person's recipes and foods are never read or changed", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const { recipe } = (
    await json(
      setup.admin,
      "/api/recipes",
      lunch([{ food_id: foods.beans, grams: 200 }]),
    )
  ).body;
  assert.deepEqual(await json(setup.member, "/api/recipes"), {
    status: 200,
    body: { recipes: [] },
  });
  const notFound = {
    status: 404,
    body: { error: { code: "recipe_not_found" } },
  };
  assert.deepEqual(
    await json(
      setup.member,
      "/api/recipes",
      lunch([{ source_food_id: foods.chicken, grams: 100 }], {
        id: recipe.id,
        revision: 1,
      }),
    ),
    notFound,
  );
  for (const path of ["/api/recipes/drop", "/api/recipes/restore"])
    assert.deepEqual(
      await json(setup.member, path, { id: recipe.id, revision: 1 }),
      notFound,
    );
  assert.deepEqual(
    await json(
      setup.member,
      "/api/recipes",
      lunch([{ food_id: foods.beans, grams: 200 }]),
    ),
    { status: 404, body: { error: { code: "food_not_found", part: 1 } } },
  );
});

test("an input whose food lost its protein keeps its name and amount beside the issue", async (context) => {
  const setup = await twoUsers(context, "fallback");
  const foods = await pantry(setup);
  const { recipe } = (
    await json(
      setup.admin,
      "/api/recipes",
      lunch([
        { source_food_id: foods.chicken, grams: 900 },
        { food_id: foods.rice, servings: 4 },
      ]),
    )
  ).body;
  const edited = await json(
    setup.admin,
    `/api/foods/${foods.rice}`,
    { protein_g: null },
    "PATCH",
  );
  assert.equal(edited.status, 200);
  const issue = { code: "ingredient_protein_unknown", part: 2 };
  const listed = (await json(setup.admin, "/api/recipes")).body.recipes[0];
  const dropped = (
    await json(setup.admin, "/api/recipes/drop", {
      id: recipe.id,
      revision: 1,
    })
  ).body.recipe;
  for (const view of [listed, dropped]) {
    assert.equal(view.nutrition, null);
    assert.deepEqual(view.nutrition_issue, issue);
    assert.equal(view.inputs[1].food_name, "Example rice");
    assert.equal(view.inputs[1].amount, "1 cup dry");
  }

  // A food whose serving basis is gone still names its input.
  setup.database
    .prepare(
      "UPDATE foods SET serving_size = NULL, serving_unit = NULL WHERE id = ?",
    )
    .run(foods.rice);
  const unusable = (await json(setup.admin, "/api/recipes")).body.recipes[0];
  assert.deepEqual(unusable.nutrition_issue, {
    code: "no_serving_basis",
    part: 2,
  });
  assert.equal(unusable.inputs[1].food_name, "Example rice");
});
