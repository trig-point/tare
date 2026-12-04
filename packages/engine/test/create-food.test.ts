import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { checkOwnedFood, ownedFoodValues } from "../src/foods/create.ts";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const rice = {
  mutation_id: "6f1c2a4e-8b3d-4c5e-9f10-2a3b4c5d6e7f",
  name: "Example jasmine rice",
  serving_size: 0.25,
  serving_unit: "cup",
  kcal: 160,
  carbs_g: 36,
  provenance: "label",
  source: "Example package label",
};
const riceHashBeforeRestaurants =
  "22a4b42d1a4ef94d6e26aefcaeabcb209107ea6e1f1720f29ad49fe089ba6f67";
async function setup(context: TestContext) {
  const users = await twoUsers(context, "fallback");
  const post = async (path: string, body: unknown, person = users.admin) => {
    const response = await person.request(path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const result = await response.json();
    return { status: response.status, ...result };
  };
  const counts = () =>
    users.database
      .prepare(
        "SELECT (SELECT count(*) FROM foods) AS foods, (SELECT count(*) FROM food_receipts) AS receipts",
      )
      .get();
  return { ...users, post, counts };
}

test("create_food stores owned foods with replayable, owner-scoped receipts", async (context) => {
  const { database, member, post, counts } = await setup(context);
  const created = await post("/api/foods", rice);
  assert.equal(created.status, 201);
  const receipt = database.prepare("SELECT request_hash FROM food_receipts");
  assert.equal(receipt.pluck().get(), riceHashBeforeRestaurants);
  assert.equal(created.food.serving_unit, "cup");
  const upper = { ...rice, mutation_id: rice.mutation_id.toUpperCase() };
  for (const replay of [rice, upper])
    assert.deepEqual(await post("/api/foods", replay), {
      ...created,
      status: 200,
      created: false,
    });
  assert.equal(
    (await post("/api/foods", { ...rice, kcal: 170 })).error.code,
    "mutation_conflict",
  );
  assert.deepEqual(counts(), { foods: 1, receipts: 1 });
  const log = { client_id: "log", food_id: created.food.id, servings: 2 };
  assert.equal((await post("/api/intake", log, member)).status, 404);
  const { entry } = await post("/api/intake", log);
  assert.deepEqual([entry.kcal, entry.carbs_g, entry.fat_g], [320, 72, null]);
});

test("create_food rejects unusable label values without leaving a food or receipt", async (context) => {
  const { database, post, counts } = await setup(context);
  const refusal = async (body: unknown) =>
    (await post("/api/foods", body)).error?.code;
  const { kcal: _kcal, ...withoutKcal } = rice;
  for (const unusable of [withoutKcal, { ...rice, kcal: null, carbs_g: null }])
    assert.equal(await refusal(unusable), "invalid_request");
  assert.equal(
    await refusal({ ...rice, source: undefined }),
    "label_source_required",
  );
  const evidence = insertSourceFood(database, {
    source: "off",
    source_key: "0000000000017",
    name: "Example oats",
    brand: null,
    serving_size: 100,
    serving_unit: "g",
    kcal: 380,
    protein_g: 13,
    carbs_g: 68,
    fat_g: 7,
    fiber_g: 10,
    provenance: "label",
    fetched_at: "2026-01-01T00:00:00.000Z",
  });
  assert.ok(evidence);
  const fromEvidence = { ...rice, source_food_id: evidence.id };
  assert.equal(await refusal(fromEvidence), "serving_basis_mismatch");
  assert.deepEqual(counts(), { foods: 0, receipts: 0 });
  const matching = { ...fromEvidence, serving_size: 100, serving_unit: "g" };
  assert.equal((await post("/api/foods", matching)).status, 201);
});

test("a restaurant food logs as eating out by default until its restaurant is cleared", async (context) => {
  const { admin, database, post } = await setup(context);
  const create = (restaurant: string) =>
    post("/api/foods", { ...rice, restaurant });
  for (const blank of ["", "  "])
    assert.equal((await create(blank)).error?.code, "invalid_request");
  const values = ownedFoodValues({ ...rice, provenance: "label" });
  assert.throws(
    () => checkOwnedFood(database, { ...values, restaurant: " " }),
    { code: "invalid_request" },
  );
  const { food } = await create("Example Grill");
  const log = async (client_id: string, eating_out?: boolean) => {
    const body = { client_id, food_id: food.id, servings: 1, eating_out };
    const { entry, error } = await post("/api/intake", body);
    return entry ? [entry.kcal_basis, entry.eating_out] : error.code;
  };
  assert.deepEqual(await log("default"), ["menu", 1]);
  assert.deepEqual(await log("switched-off", false), ["menu", 0]);
  const source = database.prepare(`INSERT INTO source_foods (source, source_key,
    name, kcal, provenance, fetched_at) VALUES ('usda', 'example-label',
    'Example label food', 160, 'label', '2026-01-01T00:00:00.000Z') RETURNING id`);
  const identity = database.prepare(
    "UPDATE foods SET meal_key = ?, source_food_id = ? WHERE id = ?",
  );
  for (const [mealKey, sourceId] of [
    ["example-kit", null],
    [null, source.pluck().get()],
  ]) {
    identity.run(mealKey, sourceId, food.id);
    assert.deepEqual(await log(`kept-${mealKey ?? sourceId}`), ["label", 0]);
  }
  identity.run(null, null, food.id);
  const edit = async (body: unknown) => {
    const patch = { method: "PATCH", body: JSON.stringify(body) };
    return (await (await admin.request(`/api/foods/${food.id}`, patch)).json())
      .food;
  };
  assert.equal((await edit({ kcal: 170 })).restaurant, "Example Grill");
  assert.equal((await edit({ restaurant: null })).restaurant, null);
  assert.deepEqual(await log("cleared"), ["label", 0]);
  assert.equal(await log("refused", true), "eating_out_not_allowed");
});
