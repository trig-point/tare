import assert from "node:assert/strict";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";

test("list_recipes filters by name, slot, nutrition and excluded foods, per person", async (context) => {
  const users = await setup(context, "access");
  const { admin, member, chicken, rice, database } = users;
  const save = async (name: string, slot: string, inputs: object[]) => {
    const saved = await json(admin, "/api/recipes", {
      name,
      slot,
      containers: 1,
      inputs,
    });
    assert.equal(saved.status, 201);
    return saved.body.recipe.id as number;
  };
  // Saved out of name order. Per container: the prepared recipe is 550 kcal, these are 200 and 120.
  await save("Example zesty plate", "Dinner", [
    { source_food_id: chicken, grams: 100 },
  ]);
  const rices = await save("Example grain pot", "Lunch", [
    { food_id: rice, servings: 1 },
  ]);
  const dropped = await save("Example dropped", "Lunch", [
    { food_id: rice, servings: 1 },
  ]);
  await json(admin, "/api/recipes/drop", { id: dropped, revision: 1 });

  const find = async (query: string, person = admin) => {
    const { status, body } = await json(person, `/api/recipes?${query}`);
    assert.equal(status, 200, query);
    return {
      names: body.recipes.map((recipe: { name: string }) =>
        recipe.name.replace("Example ", ""),
      ),
      left_out: body.left_out,
    };
  };
  const all = ["chicken and rice", "grain pot", "zesty plate"];
  const [mixed, grain, plate] = all;
  const names = async (query: string) => (await find(query)).names;
  assert.deepEqual(await names("sort=name"), all);
  // "plate" is in a recipe name only, "chicken" also in an ingredient of the plate.
  assert.deepEqual(await names("text=PLATE"), [plate]);
  assert.deepEqual(await names("text=CHICKEN"), [mixed, plate]);
  assert.deepEqual(await names("slot=dinner"), [plate]);
  assert.deepEqual(await names("kcal_min=200"), [mixed, plate]);
  assert.deepEqual(await names("kcal_max=200"), [grain, plate]);
  assert.deepEqual(await names("protein_min=24"), [mixed, plate]);
  for (const query of ["exclude=fish&exclude=RICE", "exclude=fish,+RICE,"])
    assert.deepEqual(await names(query), [plate], query);
  assert.deepEqual(await names("sort=protein_per_kcal"), [plate, mixed, grain]);
  assert.deepEqual(
    await names("text=rice&slot=Lunch&kcal_max=300&protein_min=1"),
    [grain],
  );
  const terms = (count: number) => Array(count).fill("fish").join(",");
  assert.equal((await find(`exclude=${terms(20)}`)).names.length, 3);
  for (const query of [
    "kcal_max=",
    "kcal_max=abc",
    "nope=1",
    "sort=name&sort=name",
    "exclude=,+,",
    "exclude=fish&exclude=,",
    `exclude=${terms(21)}`,
  ])
    assert.equal(
      (await json(admin, `/api/recipes?${query}`)).status,
      400,
      query,
    );

  const nothing = { unknown_nutrition: 0, unknown_ingredient: 0 };
  assert.deepEqual(await find("sort=name", member), {
    names: [],
    left_out: nothing,
  });
  assert.deepEqual(await names("text=rice&exclude=chicken"), [grain]);
  const plain = (await json(admin, "/api/recipes")).body;
  assert.equal(plain.recipes.length, 4);
  assert.equal("left_out" in plain, false);

  // A label that loses its protein leaves the recipe's nutrition uncomputable.
  database.prepare("UPDATE foods SET protein_g = NULL WHERE id = ?").run(rice);
  assert.deepEqual(await find("kcal_max=1000"), {
    names: [plate],
    left_out: { ...nothing, unknown_nutrition: 2 },
  });
  assert.deepEqual(await names("sort=protein_per_kcal"), [plate, mixed, grain]);
  // Another person's food reads as missing, so its name is unknown. The schema forbids this.
  database.exec("PRAGMA foreign_keys = OFF");
  database
    .prepare("UPDATE foods SET user_id = ? WHERE id = ?")
    .run(member.user.id, rice);
  assert.deepEqual(await find("exclude=peanut&kcal_max=1000"), {
    names: [plate],
    left_out: { ...nothing, unknown_ingredient: 2 },
  });
  assert.equal(
    (await json(admin, "/api/recipes")).body.recipes.some(
      (recipe: { id: number }) => recipe.id === rices,
    ),
    true,
  );

  const client = await mcpSession(context, users, admin.user.id);
  const result = await client.callTool({
    name: "list_recipes",
    arguments: { slot: "dinner", protein_min: 20, exclude: ["fish, RICE"] },
  });
  const found = result.structuredContent as { recipes: { name: string }[] };
  assert.deepEqual(
    found.recipes.map((recipe) => recipe.name),
    ["Example zesty plate"],
  );
});
