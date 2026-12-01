import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { createGroceryService } from "../src/grocery/flow.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { createOffAdapter } from "../src/sources/off.ts";
import { createUsdaAdapter } from "../src/sources/usda.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService, grocy, json } from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const path = "/api/pantry/groceries/batch";
const name = "Example pantry crisps";
const clock = { now: () => auth.issuedAt };
const choice = { source: "usda", fdc_id: 7001 };
const renamedName = "Another fixture name";
const candidate = {
  fdcId: choice.fdc_id,
  dataType: "Foundation",
  description: "Example pantry crisp bites",
  foodNutrients: [{ nutrientId: 1003, value: 3, unitName: "G" }],
};
type Batch = { id: number; revision: number; lines: { revision: number }[] };
const versions = (batch: Batch) => ({
  batch_id: batch.id,
  batch_revision: batch.revision,
  line: 1,
  line_revision: batch.lines[0]?.revision,
});
async function denied(
  response: Promise<Awaited<ReturnType<typeof json>>>,
  status: number,
  code: string,
) {
  const result = await response;
  assert.deepEqual([result.status, result.body.error?.code], [status, code]);
}

async function setup(context: TestContext) {
  const fetch = async (url: unknown) =>
    Response.json(
      String(url).includes("/foods/search")
        ? { foods: [candidate] }
        : candidate,
    );
  const lookup = {
    usda: createUsdaAdapter({ usdaApiKey: "fixture-key" }, { fetch }),
    off: createOffAdapter({}),
  };
  const late = <Value extends object>(get: () => Value) =>
    new Proxy({} as Value, { get: (_target, key) => Reflect.get(get(), key) });
  const harness = await twoUsers(context, "access", {
    config: { ...auth.accessConfig, grocy },
    lookup,
    stock: disabledStock,
    pantry: late(() => pantry),
    grocery: late(() => grocery),
  });
  const { database, admin } = harness;
  const options = { database, config: grocy, ownerId: admin.user.id, clock };
  const pantry = createPantryService(options);
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient(options),
    refresh: async () => {},
  });
  const request = (suffix = "", body?: unknown) =>
    json(admin, path + suffix, body);
  const post = (action: string, batch: Batch, fields = {}) =>
    request(`/${action}`, { ...versions(batch), ...fields });
  const initial = (
    await request("/draft", {
      batch_id: null,
      batch_revision: null,
      line: null,
      line_revision: null,
      fields: { name },
    })
  ).body.batch;
  return { database, admin, lookup, request, post, initial };
}

test("search uses the stored name, stages uncached choices and rename invalidates them", async (context) => {
  const { post, initial, lookup, database } = await setup(context);
  const searches = context.mock.method(lookup.usda, "searchCandidates");
  const {
    body: { batch },
  } = await post("search", initial);
  assert.equal(searches.mock.calls.at(-1)?.arguments[0], name);
  assert.deepEqual(batch.lines[0].draft.candidates, [
    { ...choice, name: candidate.description },
  ]);
  await denied(
    post("pick", batch, { choice: { ...choice, fdc_id: 7002 } }),
    400,
    "invalid_request",
  );
  const picked = (await post("pick", batch, { choice })).body.batch;
  database.prepare("UPDATE source_foods SET serving_size = 50").run();
  const confirmed = (await post("draft", picked, { fields: { kcal: 95 } })).body
    .batch;
  assert.equal(confirmed.lines[0].draft.kcal_fingerprint, undefined);
  const renamed = (await post("rename", confirmed, { name: renamedName })).body
    .batch;
  assert.deepEqual(renamed.lines[0].draft, { name: renamedName, kcal: 95 });
  await denied(post("pick", renamed, { choice }), 400, "invalid_request");
});

test("name search fences the next vendor and draft write after a rename", async (context) => {
  const { post, request, initial, lookup } = await setup(context);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const off = context.mock.method(lookup.off, "searchName");
  context.mock.method(lookup.usda, "search", async () => {
    entered.resolve();
    await release.promise;
    return { status: "ok", records: [], rejected: 0 };
  });
  const pending = post("search", initial);
  await entered.promise;
  const renamed = await post("rename", initial, { name: renamedName });
  release.resolve();
  await denied(pending, 409, "grocery_batch_changed");
  assert.equal(off.mock.callCount(), 0);
  assert.deepEqual(await request(), renamed);
});

test("food edit rejects unsupported zero and leaves the previous kcal confirmation stale", async (context) => {
  const { database, admin, post, initial } = await setup(context);
  const saved = await json(admin, "/api/foods", {
    name,
    kcal: 120,
    serving_unit: "g",
    serving_size: 100,
    provenance: "estimated",
    mutation_id: randomUUID(),
  });
  const id = saved.body.food.id;
  const drafted = (
    await post("draft", initial, { fields: { food_id: id, kcal: 0 } })
  ).body.batch;
  await denied(
    post("food-kcal", drafted, { kcal: 0 }),
    400,
    "unverified_zero_kcal",
  );
  const edited = (await post("food-kcal", drafted, { kcal: 95 })).body.batch;
  const readKcal = database.prepare("SELECT kcal FROM foods WHERE id = ?");
  assert.deepEqual(readKcal.get(id), { kcal: 95 });
  assert.equal(
    edited.lines[0].draft.kcal_fingerprint,
    drafted.lines[0].draft.kcal_fingerprint,
  );
  assert.ok(!edited.lines[0].blockers.includes("unverified_zero_kcal"));
});
