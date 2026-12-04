import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const fries = {
  name: "Example breakfast fries",
  kcal: 400,
  protein_g: 5,
  kcal_low: 350,
  kcal_high: 450,
  source: "Example menu board",
  kcal_basis: "menu",
  restaurant: "Example diner",
};

async function setup(context: TestContext) {
  const { admin, database } = await twoUsers(context, "fallback");
  const send = async (body: object, path = "/api/intake", method = "POST") =>
    (await admin.request(path, { method, body: JSON.stringify(body) })).json();
  const foods = () =>
    database
      .prepare<[], Record<string, unknown>>("SELECT * FROM foods ORDER BY id")
      .all();
  return { send, foods };
}

test("a one-off entry saves its food once and later logs of the name reuse it", async (context) => {
  const { send, foods } = await setup(context);
  const first = await send({ ...fries, client_id: "first" });
  const { kcal_basis: _basis, ...saved } = fries;
  const food = { ...saved, serving_size: 1, serving_unit: "serving" };
  assert.partialDeepStrictEqual(foods(), [
    { ...food, provenance: "estimated" },
  ]);
  const foodId = foods()[0]?.id;
  assert.partialDeepStrictEqual(first, {
    saved_food: "created",
    entry: { food_id: foodId, servings: null, eating_out: 1 },
  });
  const name = ` ${fries.name.toUpperCase()} `;
  const override = { name, eating_out: false, client_id: "second" };
  const second = await send({ ...fries, ...override });
  assert.deepEqual(
    [second.saved_food, second.entry.food_id, second.entry.eating_out],
    ["reused", foodId, 0],
  );
  const replay = await send({ ...fries, client_id: "second" });
  assert.equal("saved_food" in replay, false);
  // A linked one-off entry still takes one-off number edits.
  const path = `/api/intake/${second.entry.id}`;
  const edited = await send({ kcal: 420 }, path, "PATCH");
  assert.deepEqual([edited.entry.kcal, edited.entry.food_id], [420, foodId]);
  assert.equal(foods().length, 1);
});

test("a taken name with other values saves nothing, and a restaurant classifies the entry", async (context) => {
  const { send, foods } = await setup(context);
  await send({ ...fries, client_id: "saved" });
  for (const [index, change] of [
    { kcal: 410 },
    { restaurant: "Other diner" },
    { provenance: "label", kcal_basis: undefined },
  ].entries()) {
    const logged = await send({ ...fries, ...change, client_id: `${index}` });
    assert.deepEqual(
      [logged.saved_food, logged.entry.food_id],
      ["name_taken", null],
    );
  }
  assert.equal(foods().length, 1);
  const { restaurant: _restaurant, ...bare } = fries;
  assert.equal(
    (await send({ ...bare, client_id: "bare" })).saved_food,
    "reused",
  );
  const pie = { ...fries, name: "Example pie", provenance: "label" };
  const label = await send({ ...pie, kcal_basis: undefined, client_id: "pie" });
  assert.deepEqual(
    [label.entry.kcal_basis, label.entry.eating_out],
    ["menu", 1],
  );
  // Edits that keep the label claim keep the menu basis and the tag.
  const path = `/api/intake/${label.entry.id}`;
  const claim = { provenance: "label", source: pie.source };
  for (const change of [
    { kcal: 450, kcal_basis: "menu" },
    { kcal: 440 },
    { protein_g: 6 },
  ]) {
    const { entry } = await send({ ...claim, ...change }, path, "PATCH");
    assert.deepEqual([entry.kcal_basis, entry.eating_out], ["menu", 1]);
  }
  const claimed = await send({ ...pie, client_id: "claimed" });
  assert.equal(claimed.entry.kcal_basis, "menu");
  const other = { ...pie, kcal_basis: "other", client_id: "other" };
  assert.equal((await send(other)).error.code, "invalid_kcal_basis");
  const box = { name: "Example crackers", kcal: 120, packaged_food: true };
  const boxFood = (await send({ ...box, client_id: "box" })).entry.food_id;
  const tagged = { food_id: boxFood, servings: 1, eating_out: true };
  const boxed = await send({ ...tagged, client_id: "boxed" });
  assert.equal(boxed.error.code, "eating_out_not_allowed");
  const packaged = { ...pie, kcal_basis: undefined, packaged_food: true };
  const refusedPackage = await send({ ...packaged, client_id: "packaged" });
  assert.equal(refusedPackage.error.code, "invalid_request");
  const reference = { food_id: 1, servings: 1, restaurant: "Example diner" };
  const refused = await send({ ...reference, client_id: "reference" });
  assert.equal(refused.error.code, "invalid_request");
});
