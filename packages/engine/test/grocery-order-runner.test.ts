import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openRequestOverlaps } from "../src/grocery/flow.ts";
import { releaseFrozenPlan } from "../src/grocery/order-runner.ts";
import * as store from "../src/grocery/store.ts";
import { closeReservedRequest } from "../src/queries/grocery/close-reserved-request.ts";
import { settleFrozenLines } from "../src/queries/grocery/settle-frozen-lines.ts";
import { stockSettledLines } from "../src/queries/grocery/stock-settled-lines.ts";
import { mappingHarness, storeKey } from "./support/grocery-mappings.ts";
import * as order from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const now = "2026-01-01T00:00:00.000Z";
const clock = { now: () => new Date(now) };
const root = "/api/pantry/groceries/orders";
const add = "/stock/products/1/add";
const max = "/objects/stock_log";
const confirmed = (value: number) => ({ status: "confirmed" as const, value });
const reservationRead = "AND mutation_id = ? LIMIT 1";
const lineTable = "grocery_order_lines";

async function fixture(
  context: TestContext,
  mode: "mapped" | "pair" | "attached" | "unit" = "mapped",
) {
  const harness = await mappingHarness(context, "access", order.enabled, true);
  const { admin, database, grocery, routes, userId } = harness;
  const post = (path: string, body: unknown) => json(admin, root + path, body);
  const line = (index: number) => ({
    ...order.orderLine(index, "1"),
    pack_text: "two tins",
  });
  const lines = mode === "pair" ? [line(0), line(1)] : [line(0)];
  const line_ids = lines.map((row) => row.source_line_id);
  await post("", { ...order.orderPayload, lines });
  const scalar = (sql: string) => database.prepare(sql).pluck().get();
  const product = routes["/objects/products/:id"] as object;
  routes["/objects/products/2"] = { ...product, id: 2 };
  let receipt = 92;
  routes["/stock/products/2/add"] = ({ body }: { body: object }) => {
    const id = ++receipt;
    const transaction_id = String(id);
    return [{ ...body, id, product_id: 2, transaction_id, undone: 0 }];
  };
  const first = await harness.complete();
  const stored = String(scalar("SELECT plan FROM grocery_requests"));
  const intent = JSON.parse(stored);
  async function map(index: number) {
    const productId = `sku-${index}`;
    const key = { ...storeKey, issuer: order.identity.issuer, productId };
    const completed = index ? await harness.complete(null, 2) : first;
    grocery.saveMapping(userId, { ...completed, key });
  }
  const attached = mode === "attached" || mode === "unit";
  if (attached) {
    routes["/objects/locations/8"] = { id: 8, name: "Shelf", active: 1 };
    for (const entity of ["quantity_units", "products"])
      routes[`/objects/${entity}`] = [];
    const target = { ...order.identity, source_line_id: "line-0" };
    const unit = { create: { name: "Measure", name_plural: "Measures" } };
    const product = { create: { name: "Example pack" } };
    const input = {
      food: intent.food,
      quantity_per_serving: 1,
      location: { id: 8 },
      unit: mode === "unit" ? unit : { id: 4 },
      product: mode === "unit" ? product : { id: 1 },
    };
    const stage = { ...target, expected_revision: 1, input };
    const { body } = await post("/lines/setup", stage);
    await post("/lines/attach", {
      ...target,
      expected_revision: 2,
      setup_hash: body.setup_hash,
      stock_per_unit: "1",
      shelf_life_days: null,
    });
  } else for (const [index] of line_ids.entries()) await map(index);
  const expected_revision = attached ? 3 : 1;
  const selection = { ...order.identity, expected_revision, line_ids };
  const approve = async () => {
    const { status, body } = await post("/preview", selection);
    assert.equal(status, 200);
    const { snapshot_id, snapshot_hash } = body;
    return { ...selection, snapshot_id, snapshot_hash };
  };
  const approval = await approve();
  const confirm = (input = approval) => post("/confirm", input);
  const runnerId = "SELECT runner_id FROM grocery_freeze_plans ORDER BY number";
  const id = () => String(scalar(runnerId));
  const stateQuery = `SELECT state||revision FROM ${lineTable} ORDER BY id`;
  const states = () => database.prepare(stateQuery).pluck().all();
  const pause = () =>
    context.mock.method(grocery, "runFrozen", () => Promise.resolve());
  const run = () => grocery.runFrozen(userId);
  const count = (path = add) =>
    harness.calls.filter((call) => call === path).length;
  const request = () => store.readGrocery(database, userId, id());
  const stock = async () => {
    assert.equal((await confirm()).status, 200);
    return run();
  };
  const approvalTools = { approve, confirm, pause, run, stock };
  return { ...harness, ...approvalTools, id, states, count, request, intent };
}

test("a purchase settles once and can bind after a local failure", async (context) => {
  const setup = await fixture(context);
  const { database, grocery, userId, id, request, states } = setup;
  database.exec(`CREATE TEMP TRIGGER block_binding BEFORE UPDATE ON pantry_bindings
    BEGIN SELECT RAISE(IGNORE); END`);
  await setup.stock();
  assert.deepEqual(states(), ["binding_pending2"]);
  assert.equal(releaseFrozenPlan(database, id(), now), false);
  database.exec("DROP TRIGGER block_binding");
  const plan = JSON.parse(request()?.request.plan ?? "null");
  await grocery.executeReserved(userId, { mutation_id: id(), plan });
  await setup.run();
  assert.deepEqual([states(), setup.count()], [["stocked2"], 2]);
});

test("uncertain adds stay held while independent plans stock", async (context) => {
  const setup = await fixture(context, "pair");
  setup.routes[add] = () => {
    throw new Error("Response lost");
  };
  await setup.stock();
  assert.deepEqual(setup.states(), ["needs_attention2", "stocked2"]);
  const clear = "UPDATE grocery_steps SET stock_log_max = NULL";
  setup.database.exec(`${clear} WHERE state = 'uncertain'`);
  assert.equal(releaseFrozenPlan(setup.database, setup.id(), now), false);
  await setup.run();
  assert.equal(setup.count(), 2);
  assert.equal(setup.count("/stock/products/2/add"), 2);
});

test("the last product read catches a changed stock unit", async (context) => {
  const setup = await fixture(context);
  const paused = setup.hold(max);
  assert.equal((await setup.confirm()).status, 200);
  await paused.reached;
  const path = "/objects/products/:id";
  setup.routes[path] = { ...(setup.routes[path] as object), qu_id_stock: 9 };
  paused.release();
  await setup.run();
  assert.deepEqual([setup.states(), setup.count()], [["open3"], 1]);
});

test("a claimed not_sent add is rejected and never claimed again", async (context) => {
  const setup = await fixture(context);
  const refused = { status: "not_sent", reason: "transport" };
  context.mock.method(setup.client, "addStock", async () => refused);
  await setup.stock();
  const found = setup.request();
  assert.ok(found);
  assert.equal(found.steps[0]?.state, "rejected");
  const step = { request_id: found.request.id, number: 1 };
  const evidence = { product_id: 1, stock_log_max: 0 };
  assert.equal(
    store.claimGroceryStep(setup.database, step, clock, evidence),
    null,
  );
});

test("release before the insert invalidates approval and permits refreeze", async (context) => {
  const { pause, confirm, run, hold, database, id, request, approve, states } =
    await fixture(context);
  const gate = pause();
  assert.equal((await confirm()).status, 200);
  gate.mock.restore();
  const read = hold("/objects/products/1");
  const pass = run();
  await read.reached;
  assert.equal(releaseFrozenPlan(database, id(), now), true);
  read.release();
  await pass;
  assert.equal(request(), null);
  assert.equal((await confirm(await approve())).status, 200);
  await run();
  assert.deepEqual(states(), ["stocked4"]);
});

test("the combined cap counts the runner's reserved slot", async (context) => {
  const { pause, database, confirm, run, request } = await fixture(context);
  const gate = pause();
  const clone = database.prepare(`INSERT INTO grocery_requests
    SELECT NULL, user_id, ?, plan_hash, json_set(plan, '$.product.id', 2, '$.food', json_object('food_id', 999999)), generation, url, username,
    restore_nonce, food_id, food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1`);
  for (let index = 0; index < 100; index++) clone.run(randomUUID());
  const code = "grocery_overlaps_unbounded";
  assert.equal((await confirm()).body.error?.code, code);
  database.exec("UPDATE grocery_requests SET state='abandoned' WHERE id=101");
  assert.equal((await confirm()).status, 200);
  clone.run(randomUUID());
  assert.throws(() => openRequestOverlaps(database, new Set(), null), { code });
  gate.mock.restore();
  await run();
  assert.equal(request()?.request.state, "completed");
});
test("a wake at pass exit is serviced without another wake", async (context) => {
  const { pause, confirm, database, run, states } = await fixture(context);
  const gate = pause();
  assert.equal((await confirm()).status, 200);
  gate.mock.restore();
  database.exec("UPDATE grocery_order_lines SET state = 'open'");
  const wake = Promise.withResolvers<void>();
  const prepare = database.prepare.bind(database);
  const reopen = () => {
    database.exec(`UPDATE ${lineTable} SET state = 'frozen'`);
    wake.resolve(run());
  };
  const hook = context.mock.method(database, "prepare", (sql: string) => {
    hook.mock.restore();
    queueMicrotask(() => queueMicrotask(reopen));
    return prepare(sql);
  });
  await run();
  await wake.promise;
  assert.deepEqual(states(), ["stocked2"]);
});

test("standalone completion wakes a runner that waited", async (context) => {
  for (const fails of [false, true]) {
    const setup = await fixture(context);
    const { grocery, userId, hold, database, intent } = setup;
    intent.product = { id: 2 };
    const { plan } = await grocery.propose(userId, intent);
    assert.ok(plan);
    const path = "/objects/products/2";
    const held = hold(path);
    const request = { mutation_id: randomUUID(), plan };
    const execution = grocery.execute(userId, request);
    await held.reached;
    assert.equal((await setup.confirm()).status, 200);
    const prepare = context.mock.method(database, "prepare");
    const pass = setup.run();
    await setImmediate();
    const tried = () =>
      prepare.mock.calls.some(({ arguments: [sql] }) =>
        sql.includes(reservationRead),
      );
    assert.equal(tried(), false);
    if (fails) setup.routes[path] = new Response(null, { status: 503 });
    held.release();
    if (fails) await assert.rejects(execution, { code: "pantry_read_failed" });
    else await execution;
    await pass;
    assert.equal(tried(), true);
    assert.deepEqual(setup.states(), ["stocked2"]);
  }
});

test("attached stock uses its alternate location and guards line writes", async (context) => {
  const setup = await fixture(context, "attached");
  await setup.stock();
  assert.deepEqual([setup.count(), setup.states()], [2, ["stocked4"]]);
  const { database, id } = setup;
  const update = database.prepare(
    `UPDATE ${lineTable} SET state=?, revision=?`,
  );
  for (const [query, matching] of [
    [settleFrozenLines, "frozen"],
    [stockSettledLines, "binding_pending"],
  ] as const) {
    for (const guard of ["state", "revision", null]) {
      const state = guard === "state" ? "stocked" : matching;
      const revision = guard === "revision" ? 5 : 4;
      update.run(state, revision);
      const rows = query(database, { now }, { runner_id: id() });
      assert.equal(rows.length, guard ? 0 : 1);
    }
  }
});

test("setup outcomes release before an add", async (context) => {
  for (const rejected of [true, false]) {
    const setup = await fixture(context, "unit");
    const { client, database, id, request, states } = setup;
    const refusal = { status: "rejected", reason: "http" };
    context.mock.method(client, "createUnit", async () =>
      rejected ? refusal : confirmed(4),
    );
    context.mock.method(client, "createProduct", async () => confirmed(1));
    setup.routes[max] = new Response(null, { status: 503 });
    await setup.stock();
    if (!rejected) {
      const found = request();
      assert.ok(found);
      checkCloseGuards(database, found.request.id);
      assert.equal(releaseFrozenPlan(database, id(), now), true);
    }
    assert.equal(request()?.request.state, "abandoned");
    const unit = rejected ? "rejected" : "confirmed";
    const product = rejected ? "pending" : "confirmed";
    const steps = request()?.steps.map(({ state }) => state);
    assert.deepEqual(steps, [unit, product, "pending"]);
    assert.deepEqual(states(), ["open5"]);
  }
});

function checkCloseGuards(
  database: Parameters<typeof closeReservedRequest>[0],
  id: number,
) {
  const nonce = store.currentNonce(database);
  const close = (restore = nonce) =>
    closeReservedRequest(database, { now }, { id, nonce: restore });
  const add = "UPDATE grocery_steps SET";
  const stock = `WHERE request_id = ${id} AND kind = 'stock_add'`;
  const unit = `WHERE request_id = ${id} AND kind = 'unit'`;
  for (const sql of [
    "UPDATE grocery_requests SET state = 'binding_pending' WHERE state = 'open'",
    `${add} state = 'rejected' ${stock}`,
    `${add} stock_log_max = 0 ${stock}`,
    `${add} kind = 'barcode' ${stock}`,
    `${add} state = 'sending', claim_token = 'example-claim' ${unit}`,
    `${add} state = 'uncertain' ${unit}`,
  ]) {
    database.exec("SAVEPOINT guard");
    database.exec(sql);
    assert.deepEqual(close(), [], sql);
    database.exec("ROLLBACK TO guard; RELEASE guard");
  }
  assert.deepEqual(close("wrong"), []);
}
