import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createBackupJob } from "../src/backup.ts";
import { applyMigrations, openDatabase } from "../src/db.ts";
import { openRequestOverlaps } from "../src/grocery/flow.ts";
import { confirmGroceryOrder } from "../src/grocery/order-freeze.ts";
import { releaseFrozenPlan } from "../src/grocery/order-runner.ts";
import { previewGroceryOrder } from "../src/grocery/order-snapshots.ts";
import * as store from "../src/grocery/store.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { closeReservedRequest } from "../src/queries/grocery/close-reserved-request.ts";
import { parkPlanLines } from "../src/queries/grocery/park-plan-lines.ts";
import { reopenLineAttachment } from "../src/queries/grocery/reopen-line-attachment.ts";
import { reopenPlanLines } from "../src/queries/grocery/reopen-plan-lines.ts";
import { settleFrozenLines } from "../src/queries/grocery/settle-frozen-lines.ts";
import { stockSettledLines } from "../src/queries/grocery/stock-settled-lines.ts";
import { markBackup } from "../src/queries/pantry/mark-backup.ts";
import { mcpSession } from "./auth-support.ts";
import { mappingHarness, storeKey } from "./support/grocery-mappings.ts";
import * as order from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";

const now = "2026-01-01T00:00:00.000Z";
const root = "/api/pantry/groceries/orders";
const add = "/stock/products/1/add";
const max = "/objects/stock_log";
const confirmed = (value: number) => ({ status: "confirmed" as const, value });
const reservationRead = "AND mutation_id = ? LIMIT 1";
const lineTable = "grocery_order_lines";
const restoreClock = { now: () => new Date("2026-12-01T00:00:00Z") };

async function fixture(
  context: TestContext,
  mode: "mapped" | "pair" | "attached" | "unit" = "mapped",
  reuse?: "product" | "dependencies",
) {
  const harness = await mappingHarness(context, "access", order.enabled, true);
  const { admin, database, grocery, routes, userId } = harness;
  const post = (path: string, body: unknown) => json(admin, root + path, body);
  const line = (index: number) => ({
    ...order.orderLine(index, "1"),
    pack_text: "two tins",
  });
  const lines = mode === "pair" ? [line(0), line(1)] : [line(0)];
  await post("", { ...order.orderPayload, lines });
  const scalar = (sql: string) => database.prepare(sql).pluck().get();
  const products = "/objects/products";
  routes[`${products}/2`] = { ...(routes[`${products}/:id`] as object), id: 2 };
  let nextReceipt = 92;
  routes["/stock/products/2/add"] = ({ body }: { body: object }) => {
    const id = ++nextReceipt;
    const transaction_id = String(id);
    return [{ ...body, id, product_id: 2, transaction_id, undone: 0 }];
  };
  const first = await harness.complete();
  const saved = scalar("SELECT plan FROM grocery_requests");
  const intent = JSON.parse(String(saved));
  async function map(index: number) {
    const productId = `sku-${index}`;
    const key = { ...storeKey, issuer: order.identity.issuer, productId };
    const completed = index ? await harness.complete(null, 2) : first;
    grocery.saveMapping(userId, { ...completed, key });
  }
  const attached = mode === "attached" || mode === "unit";
  if (attached) {
    routes["/objects/locations/8"] = { id: 8, name: "Shelf", active: 1 };
    for (const entity of ["quantity_units", "products", "locations"])
      routes[`/objects/${entity}`] = [];
    const target = { ...order.identity, source_line_id: "line-0" };
    const unit = { create: { name: "Cup", name_plural: "Cups" } };
    const product = { create: { name: "Example pack" } };
    const input = {
      food: intent.food,
      quantity_per_serving: 1,
      location:
        reuse === "dependencies" ? { create: { name: "Shelf" } } : { id: 8 },
      unit: mode === "unit" || reuse === "dependencies" ? unit : { id: 4 },
      product: mode === "unit" || reuse ? product : { id: 1 },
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
  } else for (const [index] of lines.entries()) await map(index);
  const line_ids = lines.map(({ source_line_id }) => source_line_id);
  const expected_revision = attached ? 3 : 1;
  const selection = { ...order.identity, expected_revision, line_ids };
  const approve = async (input = selection) => {
    const { body } = await post("/preview", input);
    const { snapshot_id, snapshot_hash } = body;
    return { ...input, snapshot_id, snapshot_hash };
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
    harness.calls.filter((url) => url === path).length;
  const request = () => store.readGrocery(database, userId, id());
  const stock = () => confirm().then(run);
  const approvalTools = { approve, confirm, pause, post, run, stock, line };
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
  assert.deepEqual([states(), setup.count()], [["stocked2"], 2]);
});

test("a real backup holds open lines and invalidates approval after a retry", async (context) => {
  const { database, grocery, userId, approve, pause, confirm } =
    await fixture(context);
  const approval = await approve();
  const directory = mkdtempSync(join(tmpdir(), "tare-restore-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const backup = createBackupJob({
    database,
    directory,
    keep: 1,
    clock: restoreClock,
  });
  await backup.run({ signal: new AbortController().signal });
  pause();
  assert.equal((await confirm()).status, 200);
  const [file] = readdirSync(directory);
  assert.ok(file);
  const restored = openDatabase(join(directory, file));
  context.after(() => restored.close());
  const reader = restored.database;
  const before = store.currentNonce(reader);
  const lines = reader.prepare("SELECT * FROM grocery_order_lines ORDER BY id");
  const requests = reader.prepare("SELECT * FROM grocery_requests ORDER BY id");
  const snapshot = () => [lines.all(), requests.all()];
  const original = snapshot();
  reader.exec(
    "CREATE TEMP TRIGGER interrupt BEFORE DELETE ON pantry_backup_marker BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
  );
  assert.throws(() => recoverRequests(reader, restoreClock), /interrupted/);
  assert.deepEqual(snapshot(), original);
  assert.equal(store.currentNonce(reader), before);
  reader.exec("DROP TRIGGER interrupt");
  recoverRequests(reader, restoreClock);
  const after = store.currentRestore(reader);
  assert.notEqual(after.nonce, before);
  recoverRequests(reader, { now: () => new Date("2026-12-02T00:00:00Z") });
  assert.deepEqual(store.currentRestore(reader), after);
  const setup = {
    database: reader,
    user_id: userId,
    timezone: "UTC",
    now,
    grocery,
    grocy,
    options: {},
    freezeEnabled: true,
  };
  await assert.rejects(confirmGroceryOrder(setup, approval), {
    code: "grocery_snapshot_stale",
  });
  const { snapshot_id, waiting } = await previewGroceryOrder(setup, approval);
  assert.equal(snapshot_id, null);
  assert.equal(waiting[0]?.reason, "line_held");
});

test("restore tombstones unrequested work and owner decisions release held lines", async (context) => {
  const { database, post, pause, confirm, states } = await fixture(context);
  const ignored = { ...order.identity, source_order_id: "second-receipt" };
  const key = { ...ignored, source_line_id: "line-0" };
  await post("", {
    ...order.orderPayload,
    ...ignored,
    lines: [order.orderLine(0), order.orderLine(1)],
  });
  await post("/lines/ignore", { ...key, expected_revision: 1 });
  pause();
  assert.equal((await confirm()).status, 200);
  assert.equal(store.openSlotCount(database), 1);
  markBackup(database);
  recoverRequests(database, restoreClock);
  const freezes = database.prepare("SELECT state FROM grocery_freezes");
  assert.equal(freezes.pluck().get(), "released");
  assert.deepEqual(states(), ["held3", "ignored2", "held2"]);
  const unignored = await post("/lines/unignore", {
    ...key,
    expected_revision: 2,
  });
  assert.equal(unignored.body.lines[0]?.state, "held");
  const reconcile = async (
    decision: string,
    index: number,
    version: number,
  ) => {
    const identity = version === 1 ? order.identity : ignored;
    const reply = await post("/lines/reconcile", {
      ...identity,
      source_line_id: `line-${index}`,
      expected_revision: version,
      expected_line_revision: index === 0 ? 3 : 2,
      decision,
    });
    return reply.body.lines[index]?.state;
  };
  assert.equal(await reconcile("reopen", 0, 1), "open");
  const count = (table: "grocery_requests" | "grocery_transactions") =>
    database.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
  const before = [count("grocery_requests"), count("grocery_transactions")];
  assert.equal(await reconcile("mark_stocked", 0, 3), "stocked");
  assert.deepEqual(
    [count("grocery_requests"), count("grocery_transactions")],
    before,
  );
  assert.equal(await reconcile("ignore", 1, 4), "ignored");
});

test("a restored confirmed purchase waits for an owner decision", async (context) => {
  const setup = await fixture(context);
  const { database, grocery, userId, request, id, post, states } = setup;
  database.exec(
    "CREATE TEMP TRIGGER block_binding BEFORE UPDATE ON pantry_bindings BEGIN SELECT RAISE(IGNORE); END",
  );
  await setup.stock();
  database.exec("DROP TRIGGER block_binding");
  markBackup(database);
  recoverRequests(database, restoreClock);
  const plan = JSON.parse(request()?.request.plan ?? "null");
  const reply = await grocery.executeReserved(userId, {
    mutation_id: id(),
    plan,
  });
  assert.deepEqual(
    [reply.request?.stopped, states()],
    ["grocery_connection_changed", ["needs_attention2"]],
  );
  const abandoned = await post("/reserved/abandon", {
    mutation_id: randomUUID(),
    request_mutation_id: id(),
  });
  assert.deepEqual(
    [abandoned.status, request()?.request.state, states(), setup.count()],
    [200, "abandoned", ["held3"], 2],
  );
});

test("the owner can adopt a restored confirmed purchase without another add", async (context) => {
  const setup = await fixture(context);
  const { database, routes, post, states, request } = setup;
  let receipt: object | undefined;
  routes[add] = ({ body }: { body: object }) => {
    receipt = {
      ...body,
      id: 100,
      product_id: 1,
      transaction_id: "9000",
      undone: 0,
      transaction_type: "purchase",
    };
    return [receipt];
  };
  routes["/stock/transactions/9000"] = () => [receipt];
  database.exec(
    "CREATE TEMP TRIGGER block_binding BEFORE UPDATE ON pantry_bindings BEGIN SELECT RAISE(IGNORE); END",
  );
  await setup.stock();
  database.exec("DROP TRIGGER block_binding");
  const oldNonce = store.currentNonce(database);
  markBackup(database);
  recoverRequests(database, restoreClock);
  const input = {
    request_mutation_id: setup.id(),
    number: 1,
    transaction_id: "9000",
    restore_nonce: store.currentNonce(database),
  };
  const adopt = (patch = {}) =>
    post("/reserved/adopt", { ...input, mutation_id: randomUUID(), ...patch });
  const stale = await adopt({ restore_nonce: oldNonce });
  assert.deepEqual(
    [stale.body.request?.stopped, states()],
    ["grocery_connection_changed", ["needs_attention2"]],
  );
  const finished = { mutation_id: randomUUID() };
  const completed = await adopt(finished);
  assert.deepEqual(
    [completed.status, request()?.request.state, states(), setup.count()],
    [200, "completed", ["stocked2"], 2],
  );
  assert.equal((await adopt(finished)).body.request?.state, "completed");
  const agent = await mcpSession(context, setup, setup.userId);
  assert.ok(
    !(await agent.listTools()).tools.some(
      ({ name }) => name === "adopt_reserved_grocery_step",
    ),
  );
});

test("plain restart releases an unrequested freeze with the same nonce", async (context) => {
  const { pause, confirm, database, states } = await fixture(context);
  pause();
  assert.equal((await confirm()).status, 200);
  const before = store.currentRestore(database);
  recoverRequests(database, restoreClock);
  assert.deepEqual(
    [states(), store.currentRestore(database)],
    [["open3"], before],
  );
});

test("restore closes an open reserved order request and holds its lines", async (context) => {
  const setup = await fixture(context);
  setup.routes[max] = new Response(null, { status: 503 });
  await setup.stock();
  assert.deepEqual(
    [setup.request()?.request.state, setup.states()],
    ["open", ["frozen2"]],
  );
  markBackup(setup.database);
  recoverRequests(setup.database, restoreClock);
  await setup.run();
  assert.deepEqual(
    [setup.request()?.request.state, setup.states(), setup.count()],
    ["abandoned", ["held3"], 1],
  );
  assert.deepEqual(
    setup.request()?.steps.map(({ state }) => state),
    ["abandoned"],
  );
});

test("a refused browser reset rolls back the release of reserved work", async (context) => {
  const setup = await fixture(context, "pair");
  const { database, admin, states, request, routes } = setup;
  routes["/stock/products/2/add"] = () => {
    throw new Error("Response lost");
  };
  routes[max] = ({ search }: { search: URLSearchParams }) =>
    search.get("query[]") === "product_id=1"
      ? new Response(null, { status: 503 })
      : [];
  await setup.stock();
  assert.deepEqual(states(), ["frozen2", "needs_attention2"]);
  const before = database
    .prepare("SELECT id, state FROM grocery_requests ORDER BY id")
    .all();
  const reset = await json(admin, "/api/pantry/connection/reset", {
    replaced: true,
  });
  assert.equal(reset.status, 409);
  assert.deepEqual(
    [request()?.request.state, states()],
    ["open", ["frozen2", "needs_attention2"]],
  );
  assert.deepEqual(
    database
      .prepare("SELECT id, state FROM grocery_requests ORDER BY id")
      .all(),
    before,
  );
});

test("reserved setup adoption resumes the plan and preserves the adopted unit on release", async (context) => {
  for (const release of [false, true]) {
    const setup = await fixture(context, "unit");
    const { client, database, routes, id, post, request, states } = setup;
    const create = context.mock.method(client, "createUnit", async () => ({
      status: "uncertain",
      reason: "transport",
    }));
    context.mock.method(client, "createProduct", async () =>
      release ? { status: "rejected", reason: "http" } : confirmed(1),
    );
    await setup.stock();
    assert.deepEqual(states(), ["needs_attention4"]);
    routes["/objects/quantity_units/4"] = {
      id: 4,
      name: "Cup",
      name_plural: "Cups",
      active: 1,
    };
    const adopted = await post("/reserved/adopt", {
      mutation_id: randomUUID(),
      request_mutation_id: id(),
      number: 1,
      restore_nonce: store.currentNonce(database),
      object_id: 4,
    });
    assert.equal(adopted.status, 200);
    await setup.run();
    assert.equal(create.mock.callCount(), 1);
    assert.equal(request()?.steps[0]?.state, "adopted");
    assert.deepEqual(states(), [release ? "open5" : "stocked4"]);
    if (release) {
      const attachment = database.prepare(
        "SELECT unit_id FROM grocery_line_attachments",
      );
      assert.equal(attachment.pluck().get(), 4);
    }
  }
});

test("only the browser can release reserved work as part of reset", async (context) => {
  const setup = await fixture(context, "attached");
  const { database, admin, userId, states, request, routes } = setup;
  setup.grocery.saveMapping(userId, await setup.complete());
  const deferred = setup.pause();
  assert.equal((await setup.confirm()).status, 200);
  deferred.mock.restore();
  routes[max] = new Response(null, { status: 503 });
  await setup.run();
  assert.equal(request()?.request.state, "open");
  const agent = await mcpSession(context, setup, userId);
  const reset = { replaced: true };
  const refused = await agent.callTool({
    name: "reset_pantry_connection",
    arguments: reset,
  });
  assert.deepEqual([refused.isError, states()], [true, ["frozen4"]]);
  assert.equal(
    (await json(admin, "/api/pantry/connection/reset", reset)).status,
    200,
  );
  assert.deepEqual(
    [request()?.request.state, states()],
    ["abandoned", ["open5"]],
  );
  const cleared = database.prepare(`SELECT
    (SELECT count(*) FROM grocery_mappings) +
    (SELECT count(*) FROM grocery_line_attachments) +
    (SELECT count(*) FROM grocery_staged_setups)`);
  assert.equal(cleared.pluck().get(), 0);
});

test("uncertain adds stay held while independent plans stock", async (context) => {
  const setup = await fixture(context, "pair");
  setup.routes[add] = () => {
    throw new Error("Response lost");
  };
  await setup.stock();
  assert.deepEqual(setup.states(), ["needs_attention2", "stocked2"]);
  const lost = "UPDATE grocery_steps SET stock_log_max=NULL";
  setup.database.exec(`${lost} WHERE state='uncertain'`);
  assert.equal(releaseFrozenPlan(setup.database, setup.id(), now), false);
  await setup.run();
  const counts = [add, "/stock/products/2/add"].map(setup.count);
  assert.deepEqual(counts, [2, 2]);
});

test("a lost add can be adopted or abandoned from reserved recovery", async (context) => {
  for (const action of ["adopt", "abandon"]) {
    const setup = await fixture(context);
    const purchases: object[] = [];
    setup.routes[add] = ({ body }: { body: object }) => {
      purchases.push({
        ...body,
        id: 100,
        product_id: 1,
        transaction_id: "9000",
        transaction_type: "purchase",
        undone: 0,
      });
      throw new Error("Response lost");
    };
    setup.routes[max] = () => purchases;
    setup.routes["/stock/transactions/9000"] = () => purchases;
    await setup.stock();
    const status = await setup.post("/reserved/status", {
      mutation_id: setup.id(),
    });
    assert.equal(status.body.recovery.abandon, true);
    assert.equal(status.body.recovery.adopt.number, 1);
    assert.equal(status.body.recovery.purchases[0].transaction_id, "9000");
    const result = await setup.post(`/reserved/${action}`, {
      mutation_id: randomUUID(),
      request_mutation_id: setup.id(),
      ...(action === "adopt" && {
        number: 1,
        transaction_id: "9000",
        restore_nonce: status.body.restore_nonce,
      }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(setup.states(), [
      action === "adopt" ? "stocked2" : "held3",
    ]);
    assert.equal(purchases.length, 1);
  }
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
  assert.equal(found?.steps[0]?.state, "rejected");
  assert.deepEqual(setup.states(), ["needs_attention2"]);
  assert.equal(releaseFrozenPlan(setup.database, setup.id(), now), false);
  const step = { request_id: found?.request.id ?? -1, number: 1 };
  const clock = { now: () => new Date(now) };
  const proof = { product_id: 1, stock_log_max: 0 };
  const claim = store.claimGroceryStep(setup.database, step, clock, proof);
  assert.equal(claim, null);
});

test("release before the insert invalidates approval and permits refreeze", async (context) => {
  const { pause, confirm, run, hold, database, id, request, approve, states } =
    await fixture(context);
  const gate = pause();
  assert.equal((await confirm()).status, 200);
  gate.mock.restore();
  const setupNonce = store.currentNonce(database);
  const rotate = database.prepare("UPDATE grocery_restore_nonce SET nonce=?");
  rotate.run(randomUUID());
  assert.equal(releaseFrozenPlan(database, id(), now), false);
  assert.deepEqual(states(), ["frozen2"]);
  rotate.run(setupNonce);
  const read = hold("/objects/products/1");
  const pass = run();
  await read.reached;
  assert.equal(releaseFrozenPlan(database, id(), now), true);
  read.release();
  await pass;
  assert.equal(request(), null);
  await confirm(await approve());
  await run();
  assert.deepEqual(states(), ["stocked4"]);
});

test("the combined cap counts the runner's reserved slot", async (context) => {
  const setup = await fixture(context, "pair");
  const { pause, database, confirm, approve, post, run, request } = setup;
  const gate = pause();
  const selected = { ...order.identity, expected_revision: 1 };
  const first = await approve({ ...selected, line_ids: ["line-0"] });
  const source_order_id = "receipt-2";
  const lines = [setup.line(1)];
  await post("", { ...order.orderPayload, source_order_id, lines });
  const other = { ...selected, source_order_id, line_ids: ["line-1"] };
  const next = await approve(other);
  const clone = database.prepare(`INSERT INTO grocery_requests
    SELECT NULL, user_id, ?, plan_hash, json_set(plan, '$.product.id', 99, '$.food', json_object('food_id', 999999)), generation, url, username,
    restore_nonce, food_id, food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1`);
  for (let index = 0; index < 99; index++) clone.run(randomUUID());
  const code = "grocery_overlaps_unbounded";
  await confirm(first);
  assert.equal((await confirm(next)).body.error?.code, code);
  assert.deepEqual(setup.states(), ["frozen2", "open1", "open1"]);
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
  const reopen = () => {
    database.exec(`UPDATE ${lineTable} SET state = 'frozen'`);
    wake.resolve(run());
  };
  const hook = context.mock.method(database, "prepare", (sql: string) => {
    hook.mock.restore();
    queueMicrotask(() => queueMicrotask(reopen));
    return database.prepare(sql);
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
    const input = { mutation_id: randomUUID(), plan };
    const execution = grocery.execute(userId, input);
    await held.reached;
    const prepare = context.mock.method(database, "prepare");
    assert.equal((await setup.confirm()).status, 200);
    const pass = setup.run();
    const reads = ({ arguments: [sql] }: { arguments: [string] }) =>
      sql.includes(reservationRead);
    const tried = () => prepare.mock.calls.some(reads);
    assert.equal(tried(), false);
    if (fails) setup.routes[path] = new Response(null, { status: 503 });
    held.release();
    await (fails ? assert.rejects(execution) : execution);
    await pass;
    assert.deepEqual([tried(), setup.states()], [true, ["stocked2"]]);
  }
});

test("attached stock uses its alternate location and guards line writes", async (context) => {
  const setup = await fixture(context, "attached");
  const send = context.mock.method(setup.client, "addStock");
  await setup.stock();
  assert.equal(send.mock.calls[0]?.arguments[2].location_id, 8);
  assert.deepEqual([setup.count(), setup.states()], [2, ["stocked4"]]);
  const { database, id } = setup;
  const update = database.prepare(`UPDATE ${lineTable} SET state=?,revision=?`);
  const settlement = { now, next_state: "binding_pending" };
  const key = { runner_id: id(), restored_purchase: 0 };
  for (const [query, matching] of [
    [settleFrozenLines, "frozen"],
    [stockSettledLines, "binding_pending"],
    [reopenPlanLines, "frozen"],
    [parkPlanLines, "frozen"],
  ] as const) {
    for (const guard of ["state", "revision", null]) {
      const state = guard === "state" ? "stocked" : matching;
      const revision = guard === "revision" ? 5 : 4;
      update.run(state, revision);
      const rows = query(database, settlement, key);
      assert.equal(rows.length, guard ? 0 : 1);
    }
  }
});

test("setup outcomes release before an add", async (context) => {
  for (const rejected of [true, false]) {
    const setup = await fixture(context, "unit");
    const { client, database, id, request, states } = setup;
    const refusal = { status: "rejected", reason: "http" };
    const unitResult = rejected ? refusal : confirmed(4);
    context.mock.method(client, "createUnit", async () => unitResult);
    context.mock.method(client, "createProduct", async () => confirmed(1));
    setup.routes[max] = new Response(null, { status: 503 });
    await setup.stock();
    if (!rejected) {
      checkCloseGuards(database, request()?.request.id ?? -1);
      assert.equal(releaseFrozenPlan(database, id(), now), true);
    }
    assert.equal(request()?.request.state, "abandoned");
    const steps = request()?.steps.map((step) => step.state);
    const expected = rejected ? "rejected,pending" : "confirmed,confirmed";
    assert.equal(steps?.join(","), `${expected},pending`);
    assert.deepEqual(states(), ["open5"]);
  }
});

type Database = Parameters<typeof closeReservedRequest>[0];
function checkCloseGuards(database: Database, id: number) {
  const key = { id, nonce: store.currentNonce(database) };
  const close = () => closeReservedRequest(database, { now }, key);
  const step = "UPDATE grocery_steps SET";
  const stock = "WHERE request_id = ? AND kind = 'stock_add'";
  const unit = "WHERE request_id = ? AND kind = 'unit'";
  for (const sql of [
    "UPDATE grocery_requests SET state = 'binding_pending' WHERE id = ?",
    `${step} state = 'rejected' ${stock}`,
    `${step} stock_log_max = 0 ${stock}`,
    `${step} kind = 'barcode' ${stock}`,
    `${step} state = 'sending', claim_token = 'example-claim' ${unit}`,
    `${step} state = 'uncertain' ${unit}`,
  ]) {
    database.exec("SAVEPOINT guard");
    database.prepare(sql).run(id);
    assert.equal(close().length, 0, sql);
    database.exec("ROLLBACK TO guard; RELEASE guard");
  }
  key.nonce = "wrong";
  assert.equal(close().length, 0);

  const read = database.prepare<[], Parameters<typeof reopenLineAttachment>[2]>(
    "SELECT *, line_revision_seen AS attached_revision FROM grocery_line_attachments",
  );
  const row = read.get();
  assert.ok(row);
  const ids = {
    unit_id: null,
    location_id: null,
    product_id: null,
    food_id: null,
  };
  const reopen = (attachment: typeof row) =>
    reopenLineAttachment(
      database,
      { ...ids, reopened_revision: row.attached_revision + 1 },
      attachment,
    ).changes;
  for (const mismatch of [
    { line_id: -1 },
    { attached_revision: -1 },
    { generation: -1 },
    { restore_nonce: "wrong" },
  ]) {
    assert.equal(reopen({ ...row, ...mismatch }), 0, JSON.stringify(mismatch));
    assert.deepEqual(read.get(), row);
  }
  database.exec("SAVEPOINT guard");
  assert.equal(reopen(row), 1);
  database.exec("ROLLBACK TO guard; RELEASE guard");
}

for (const mode of ["product", "dependencies"] as const) {
  test(`release reuses ${mode === "product" ? "product and food" : "unit and location"}`, async (context) => {
    const {
      routes,
      database,
      stock,
      states,
      approve,
      confirm,
      run,
      admin,
      post,
      count,
      userId,
    } = await fixture(context, "attached", mode);
    const creates = new Map<string, number>();
    for (const [entity, id] of [
      ["products", 1],
      ["quantity_units", 4],
      ["locations", 8],
    ] as const) {
      const path = `/objects/${entity}`;
      const objectPath = `${path}/${id}`;
      routes[path] = ({ body }: { body?: object }) => {
        if (!body) return creates.has(entity) ? [routes[objectPath]] : [];
        creates.set(entity, (creates.get(entity) ?? 0) + 1);
        routes[objectPath] = {
          ...(routes[`${path}/:id`] as object),
          ...body,
          id,
          active: Number(entity !== "products"),
        };
        return { created_object_id: id };
      };
    }
    await stock();
    assert.deepEqual(states(), ["open5"]);
    const ids = database
      .prepare(
        "SELECT unit_id, location_id, product_id, food_id FROM grocery_line_attachments",
      )
      .raw();
    const expected = mode === "product" ? [null, null, 1, 2] : [4, 8, 1, 2];
    assert.deepEqual(ids.all(), [expected]);
    const product = "/objects/products/1";
    routes[product] = { ...(routes[product] as object), active: 1 };
    if (mode === "dependencies") {
      const reset = "/api/pantry/connection/reset";
      assert.ok((await approve()).snapshot_id);
      for (const [path, reason] of [
        [product, "product_changed"],
        ["/objects/quantity_units/4", "unit_changed"],
        ["/objects/locations/8", "location_changed"],
      ] as const) {
        const object = routes[path] as object;
        routes[path] = { ...object, name: "Renamed in Grocy" };
        const { body } = await post("/preview", {
          ...order.identity,
          expected_revision: 3,
          line_ids: ["line-0"],
        });
        routes[path] = object;
        assert.deepEqual(body.waiting, [{ source_line_id: "line-0", reason }]);
        assert.equal(body.snapshot_id, null);
      }
      assert.equal(count(), 1);
      assert.deepEqual(states(), ["open5"]);
      routes[max] = new Response(null, { status: 503 });
      assert.equal((await confirm(await approve())).status, 200);
      await run();
      const runner = database
        .prepare<[], string>(
          "SELECT runner_id FROM grocery_freeze_plans ORDER BY freeze_id DESC LIMIT 1",
        )
        .pluck()
        .get();
      assert.ok(runner);
      const request = store.readGrocery(database, userId, runner);
      assert.deepEqual(
        request?.steps.map(({ state }) => state),
        ["pending"],
      );
      assert.equal(releaseFrozenPlan(database, runner, now), true);
      assert.deepEqual(ids.all(), [expected]);
      assert.equal((await json(admin, reset, { replaced: true })).status, 200);
      assert.deepEqual(ids.all(), []);
      return;
    }
    assert.equal((await confirm(await approve())).status, 200);
    await run();
    assert.equal(creates.get("products"), 1);
    assert.equal(
      database.prepare("SELECT count(*) FROM foods").pluck().get(),
      2,
    );
    assert.deepEqual(states(), ["stocked6"]);
  });
}

test("migration 0068 preserves a 0067 attachment", async (context) => {
  const { database } = await fixture(context, "attached");
  const columns = ["unit_id", "location_id", "product_id", "food_id"];
  const forget = "DELETE FROM schema_migrations WHERE name = ?";
  database.prepare(forget).run("0068_grocery_attachment_reuse.sql");
  for (const column of columns)
    database.exec(`ALTER TABLE grocery_line_attachments DROP COLUMN ${column}`);
  const read = database.prepare("SELECT * FROM grocery_line_attachments");
  const before = read.get() as object;
  assert.ok(before);
  applyMigrations(database);
  const newFields = Object.fromEntries(columns.map((column) => [column, null]));
  assert.deepEqual(read.get(), { ...before, ...newFields });
  for (const column of columns)
    assert.throws(
      () => database.exec(`UPDATE grocery_line_attachments SET ${column} = 0`),
      /CHECK/,
    );
});
