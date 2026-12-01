import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { addSourceFood } from "../src/lookup/index.ts";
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
const renamedName = "Renamed crisps";
const serving = { name, kcal: 120, serving_unit: "g", serving_size: 100 };
const label = { ...serving, provenance: "label", source: "Example label" };
const candidate = {
  fdcId: 7001,
  dataType: "Foundation",
  description: name,
  foodNutrients: [{ nutrientId: 1008, value: 120, unitName: "KCAL" }],
};
const miss = { status: "ok" as const, records: [], rejected: 0 };
type Batch = { id: number; revision: number; lines: { revision: number }[] };

async function setup(context: TestContext, search?: () => Promise<Response>) {
  const fetch = async (url: unknown) =>
    String(url).includes("/foods/search")
      ? (search?.() ?? Response.json({ foods: [candidate] }))
      : Response.json(candidate);
  const lookup = {
    usda: createUsdaAdapter({ usdaApiKey: "fixture-key" }, { fetch }),
    off: createOffAdapter({}),
  };
  const pantry = {} as ReturnType<typeof createPantryService>;
  const { database, admin } = await twoUsers(context, "access", {
    config: { ...auth.accessConfig, grocy },
    lookup,
    stock: disabledStock,
    pantry,
    grocery: Object.create(null),
  });
  const options = { database, config: grocy, ownerId: admin.user.id, clock };
  Object.assign(pantry, createPantryService(options));
  const request = (suffix = "", body?: unknown) =>
    json(admin, path + suffix, body);
  const post = (action: string, batch: Batch, fields = {}) =>
    request(`/${action}`, {
      batch_id: batch.id,
      batch_revision: batch.revision,
      line: 1,
      line_revision: batch.lines[0]?.revision,
      ...fields,
    });
  const initial = await request("/draft", {
    batch_id: null,
    batch_revision: null,
    line: null,
    line_revision: null,
    fields: { name },
  });
  return { database, admin, lookup, request, post, batch: initial.body.batch };
}

test("search preserves a USDA failure when the second request succeeds", async (context) => {
  let calls = 0;
  const { batch, post, lookup } = await setup(context, async () =>
    ++calls === 1
      ? new Response(null, { status: 429 })
      : Response.json({ foods: [] }),
  );
  context.mock.method(lookup.off, "searchName", async () => miss);
  const { body } = await post("search", batch);
  const { result, sources } = body.batch.lines[0].draft.lookup;
  assert.deepEqual([result, sources.usda], ["needs_label", "rate_limited"]);
});

test("rename drops search evidence, keeps the label and raw name, and refuses unsafe text", async (context) => {
  const { database, batch, post, request } = await setup(context);
  const searched = (await post("search", batch)).body.batch;
  database
    .prepare(
      "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.label', json(?), '$.raw_name', ?)",
    )
    .run(JSON.stringify(label), name);
  const before = await request();
  const refused = await post("rename", searched, { name: grocy.apiKey });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "grocery_text_refused");
  assert.deepEqual(await request(), before);
  const { body } = await post("rename", searched, { name: renamedName });
  const expected = { name: renamedName, label, raw_name: name };
  assert.deepEqual(body.batch.lines[0].draft, expected);
});

test("name search discards a late USDA candidate response before staging", async (context) => {
  const { batch, post, request, lookup } = await setup(context);
  const reply = await lookup.usda.searchCandidates(name);
  assert.equal(reply.status, "ok");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const consume = context.mock.fn(() => reply.foods);
  context.mock.method(lookup.usda, "search", async () => miss);
  context.mock.method(lookup.usda, "searchCandidates", async () => {
    entered.resolve();
    await release.promise;
    return Object.defineProperty({ ...reply }, "foods", { get: consume });
  });
  const pending = post("search", batch);
  await entered.promise;
  const renamed = await post("rename", batch, { name: renamedName });
  release.resolve();
  assert.equal((await pending).body.error.code, "grocery_batch_changed");
  assert.equal(consume.mock.callCount(), 0);
  assert.deepEqual(await request(), renamed);
});

test("only a label-backed owned food accepts zero kcal", async (context) => {
  const { database, admin, lookup, batch, post } = await setup(context);
  const source = await addSourceFood(database, lookup, candidate.fdcId);
  const save = (fields: object) => {
    const body = { ...serving, ...fields, mutation_id: randomUUID() };
    return json(admin, "/api/foods", body);
  };
  const { source_food_id } = source;
  const saved = await save({ provenance: "estimated", source_food_id });
  const id = saved.body.food.id;
  const link = async (batch: Batch, food_id: number) =>
    (await post("draft", batch, { fields: { food_id, kcal: 0 } })).body.batch;
  const draft = await link(batch, id);
  const refused = await post("food-kcal", draft, { kcal: 0 });
  assert.deepEqual(
    [refused.status, refused.body.error?.code],
    [400, "unverified_zero_kcal"],
  );
  const readKcal = database.prepare("SELECT kcal FROM foods WHERE id = ?");
  assert.deepEqual(readKcal.get(id), { kcal: 120 });
  const edited = (await post("food-kcal", draft, { kcal: 95 })).body.batch;
  assert.ok(!edited.lines[0].blockers.includes("unverified_zero_kcal"));
  const labeled = await link(edited, (await save(label)).body.food.id);
  assert.equal((await post("food-kcal", labeled, { kcal: 0 })).status, 200);
});
