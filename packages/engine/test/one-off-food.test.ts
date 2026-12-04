import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const fries = {
  name: "Anytime Breakfast Burritos French fries",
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
    entry: { food_id: foodId, servings: null, eating_out: 0 },
  });
  const name = ` ${fries.name.toUpperCase()} `;
  const second = await send({ ...fries, name, client_id: "second" });
  assert.deepEqual(
    [second.saved_food, second.entry.food_id],
    ["reused", foodId],
  );
  const replay = await send({ ...fries, client_id: "second" });
  assert.equal("saved_food" in replay, false);
  // A linked one-off entry still takes one-off number edits.
  const path = `/api/intake/${second.entry.id}`;
  const edited = await send({ kcal: 420 }, path, "PATCH");
  assert.deepEqual([edited.entry.kcal, edited.entry.food_id], [420, foodId]);
  assert.equal(foods().length, 1);
});

test("a taken name with other values saves nothing", async (context) => {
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
  const reference = { food_id: 1, servings: 1, restaurant: "Example diner" };
  const refused = await send({ ...reference, client_id: "reference" });
  assert.equal(refused.error.code, "invalid_request");
});
