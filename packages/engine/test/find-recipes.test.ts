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
  // Per container: the prepared recipe is 550 kcal, these two are 200 and 120.
  await save("Example plain chicken", "Dinner", [
    { source_food_id: chicken, grams: 100 },
  ]);
  const rices = await save("Example rice pot", "Lunch", [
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
  const all = ["chicken and rice", "plain chicken", "rice pot"];
  const names = async (query: string) => (await find(query)).names;
  assert.deepEqual(await names("sort=name"), all);
  assert.deepEqual(await names("text=CHICKEN"), all.slice(0, 2));
  assert.deepEqual(await names("slot=dinner"), ["plain chicken"]);
  assert.deepEqual(await names("kcal_min=200"), all.slice(0, 2));
  assert.deepEqual(await names("kcal_max=200"), all.slice(1));
  assert.deepEqual(await names("protein_min=24"), all.slice(0, 2));
  assert.deepEqual(await names("exclude=fish&exclude=RICE"), ["plain chicken"]);
  assert.deepEqual(await names("sort=protein_per_kcal"), [
    "plain chicken",
    "chicken and rice",
    "rice pot",
  ]);
  assert.deepEqual(
    await names("text=rice&slot=Lunch&kcal_max=300&protein_min=1"),
    ["rice pot"],
  );
  for (const query of ["kcal_max=", "kcal_max=abc", "nope=1", "sort=a&sort=b"])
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
  assert.deepEqual(await names("text=rice&exclude=chicken"), ["rice pot"]);
  const plain = (await json(admin, "/api/recipes")).body;
  assert.equal(plain.recipes.length, 4);
  assert.equal("left_out" in plain, false);

  // A label that loses its protein leaves the recipe's nutrition uncomputable.
  database.prepare("UPDATE foods SET protein_g = NULL WHERE id = ?").run(rice);
  assert.deepEqual(await find("kcal_max=1000"), {
    names: ["plain chicken"],
    left_out: { ...nothing, unknown_nutrition: 2 },
  });
  assert.deepEqual(await names("sort=protein_per_kcal"), [
    "plain chicken",
    "chicken and rice",
    "rice pot",
  ]);
  // Another person's food reads as missing, so its name is unknown. The schema forbids this.
  database.exec("PRAGMA foreign_keys = OFF");
  database
    .prepare("UPDATE foods SET user_id = ? WHERE id = ?")
    .run(member.user.id, rice);
  assert.deepEqual(await find("exclude=peanut&kcal_max=1000"), {
    names: ["plain chicken"],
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
    arguments: { slot: "dinner", protein_min: 20, exclude: ["rice"] },
  });
  const found = result.structuredContent as { recipes: { name: string }[] };
  assert.deepEqual(
    found.recipes.map((recipe) => recipe.name),
    ["Example plain chicken"],
  );
});
