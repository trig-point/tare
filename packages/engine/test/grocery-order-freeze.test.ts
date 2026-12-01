import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { sha256 } from "../src/grocery/flow.ts";
import { confirmOrderOutput } from "../src/grocery/order-freeze.ts";
import { reservedOrderOutput } from "../src/grocery/order-reserved.ts";
import { linkedFreezeShipped } from "../src/grocery/orders.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { isGroceryOperation } from "../src/pantry/egress.ts";
import { insertFreezeLine } from "../src/queries/grocery/insert-freeze-line.ts";
import { readOrderFreezeLines } from "../src/queries/grocery/read-order-freeze-lines.ts";
import { readOrderFreezePlans } from "../src/queries/grocery/read-order-freeze-plans.ts";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { mappingHarness, storeKey } from "./support/grocery-mappings.ts";
import {
  enabled,
  identity,
  orderLine,
  orderPayload,
} from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const root = "/api/pantry/groceries/orders";
const confirmPath = `${root}/confirm`;
const reservedPath = `${root}/reserved`;
const productPath = "/objects/products/1";
const stale = "grocery_snapshot_stale";
async function fixture(context: TestContext, flag?: boolean) {
  const harness = await mappingHarness(context, "access", enabled, flag);
  const { admin, database, grocery, userId } = harness;
  const drain = () => runFrozen(userId);
  const runFrozen = grocery.runFrozen;
  const paused = Promise.withResolvers<void>();
  context.mock.method(grocery, "runFrozen", () => paused.promise);
  context.after(() => paused.resolve());
  const prepare = database.prepare.bind(database);
  const exec = database.exec.bind(database);
  const scalar = (sql: string) => prepare(sql).pluck().get();
  const post = (path: string, body: unknown) => json(admin, root + path, body);
  const confirm = (input: unknown) => post("/confirm", input);
  const refuse = async (input: unknown, code: string, status = 409) => {
    const reply = await confirm(input);
    assert.deepEqual([reply.status, reply.body.error?.code], [status, code]);
  };
  const line_ids = ["line-0", "line-1"];
  const approve = async () => {
    const input = { ...identity, expected_revision: 1, line_ids };
    const { body } = await post("/preview", input);
    const { snapshot_id, snapshot_hash } = body;
    return { ...input, snapshot_id, snapshot_hash };
  };
  const mapped = { ...orderLine(0, "1"), pack_text: "two tins" };
  await post("", { ...orderPayload, lines: [mapped, orderLine(1)] });
  const key = { ...storeKey, issuer: identity.issuer, productId: "sku-0" };
  grocery.saveMapping(userId, { ...(await harness.complete()), key });
  const count = () => scalar("SELECT count(*) FROM grocery_freezes");
  const state = () => scalar("SELECT state FROM grocery_order_previews");
  const sql = { exec, scalar, prepare, count, state };
  const requests = { post, confirm, refuse, approve };
  return { ...harness, drain, sql, requests, input: await approve() };
}
test("confirmation refuses open requests and unrequested freezes", async (context) => {
  const setup = await fixture(context, true);
  const { exec, scalar, prepare, count } = setup.sql;
  const { input, hold } = setup;
  const { refuse, confirm, approve, post } = setup.requests;
  const preview = String(scalar("SELECT plans FROM grocery_order_previews"));
  const update = prepare("UPDATE grocery_order_previews SET plans = ?");
  update.run("[]");
  await refuse(input, stale);
  update.run(preview);
  const claims = { sub: "", common_name: "example-agent" };
  const headers = assertionHeader(await signAccessToken(claims));
  const agent = await mcpSession(context, setup, setup.userId);
  const servicePost = (path: string, body: unknown) =>
    setup.app.request(path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const service = await servicePost(confirmPath, input);
  assert.equal(service.status, 403);
  assert.equal((await service.json()).error.code, "forbidden");
  assert.equal((await servicePost(reservedPath, identity)).status, 403);
  assert.equal((await json(setup.member, reservedPath, identity)).status, 403);
  const tools = (await agent.listTools()).tools;
  for (const operation of ["confirm_grocery_order", "read_reserved_grocery"]) {
    const hasOperation = ({ name }: { name: string }) => name === operation;
    assert.ok(!tools.some(hasOperation), operation);
    assert.ok(!agentOperationsFor("access").some(hasOperation), operation);
    assert.ok(!agentOperationsFor("fallback").some(hasOperation), operation);
    assert.ok(isGroceryOperation(operation), operation);
  }
  const heldList = hold(productPath);
  const listing = post("/read", identity);
  await heldList.reached;
  const paused = hold(productPath);
  const first = confirm(input);
  await paused.reached;
  const reply = await confirm(input).finally(paused.release);
  heldList.release();
  assert.deepEqual([reply.status, (await first).status], [200, 409]);
  const { status, body } = await listing;
  assert.deepEqual([status, body.error?.code], [409, "grocery_order_changed"]);
  const [{ plan }] = JSON.parse(preview);
  const stored = prepare("SELECT plan, runner_id FROM grocery_freeze_plans");
  const [text, runner] = stored.raw().get() as [string, string];
  const plans = [{ number: 1, line_ids: ["line-0"], plan_hash: sha256(text) }];
  const summary = confirmOrderOutput.parse(reply.body);
  assert.deepEqual([summary, text], [{ freeze_id: 1, plans }, plan]);
  assert.match(runner, runnerIdPattern);
  const states = `SELECT state || revision FROM grocery_order_lines ORDER BY id`;
  assert.deepEqual(prepare(states).pluck().all(), ["frozen2", "open1"]);
  const versions = `SELECT revision, line_revision, grocery_order_previews.state
    FROM grocery_orders, grocery_freeze_lines, grocery_order_previews`;
  assert.deepEqual(prepare(versions).raw().all(), [[1, 2, "consumed"]]);
  await refuse(input, stale);
  const insert = prepare(`INSERT INTO grocery_freeze_plans
    SELECT freeze_id, 2, plan_hash, ?, ? FROM grocery_freeze_plans`);
  assert.throws(() => insert.run(plan, randomUUID()), /CHECK/);
  assert.throws(() => insert.run(plan, runner), /kept/);
  assert.equal(count(), 1);
  const duplicate = `INSERT INTO grocery_freezes SELECT NULL, user_id, order_id, order_revision,
    preview_id, snapshot_hash, generation, restore_nonce, state, created_at FROM grocery_freezes`;
  assert.throws(() => exec(duplicate), /UNIQUE/);
  const editPlan = "UPDATE grocery_freeze_plans SET plan = '{}'";
  assert.throws(() => exec(editPlan), /immutable/);
  assert.throws(() => exec("DELETE FROM grocery_freeze_plans"), /kept/);
  exec(`UPDATE grocery_freezes SET state = 'released';
    UPDATE grocery_order_lines SET state = 'open' WHERE id = 1`);
  await confirm(await approve());
  assert.equal(scalar("SELECT count(*) FROM grocery_freeze_lines"), 2);
});
test("confirmation rejects invalid approvals and rolls back failed writes", async (context) => {
  const setup = await fixture(context, true);
  const { exec, scalar, prepare, count, state } = setup.sql;
  const { input, hold, routes } = setup;
  const { refuse, post } = setup.requests;
  await refuse({ ...input, line_ids: ["line-0"] }, stale);
  await refuse({ ...input, snapshot_hash: "0".repeat(64) }, stale);
  const owner = prepare("UPDATE grocery_orders SET user_id = ?");
  owner.run(setup.member.user.id);
  await refuse(input, "grocery_not_found", 404);
  owner.run(setup.userId);
  const cas = [
    ["grocery_order_lines", "grocery_order_changed"],
    ["grocery_order_previews", stale],
  ] as const;
  for (const [table, code] of cas) {
    exec(`CREATE TEMP TRIGGER refuse BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(IGNORE); END`);
    await refuse(input, code);
    exec("DROP TRIGGER refuse");
  }
  assert.equal(scalar("SELECT max(revision) FROM grocery_order_lines"), 1);
  exec("UPDATE grocery_order_lines SET revision = 2");
  await refuse(input, stale);
  exec("UPDATE grocery_order_lines SET revision = 1");
  const product = routes["/objects/products/:id"] as object;
  routes[productPath] = { ...product, location_id: 5 };
  await refuse(input, stale);
  delete routes[productPath];
  const pause = hold(productPath);
  const pending = refuse(input, "grocery_order_changed");
  await pause.reached;
  const change = {
    ...identity,
    expected_revision: 1,
    lines: [orderLine(1, "3")],
  };
  await post("/amend", change).finally(pause.release);
  await pending;
  exec("UPDATE grocery_restore_nonce SET nonce = 'new-restore'");
  await refuse(input, "grocery_connection_changed");
  assert.deepEqual([count(), state()], [0, "active"]);
});
test("the default freeze flag refuses before any Grocy reads", async (context) => {
  const setup = await fixture(context);
  const before = setup.calls.length;
  assert.equal(linkedFreezeShipped, false);
  await setup.requests.refuse(setup.input, "grocery_freeze_disabled");
  const { count, state } = setup.sql;
  const observed = [setup.calls.length, count(), state()];
  assert.deepEqual(observed, [before, 0, "active"]);
  assert.equal(
    (await json(setup.member, confirmPath, setup.input)).status,
    403,
  );
});

test("the owner reads recent freezes and their runner requests", async (context) => {
  const { grocery, input, requests, sql, userId } = await fixture(
    context,
    true,
  );
  const read = async () => {
    const reply = await requests.post("/reserved", identity);
    assert.equal(reply.status, 200);
    return reply.body.freezes;
  };
  assert.deepEqual(await read(), []);
  const missing = await requests.post("/reserved", {
    ...identity,
    source_order_id: "missing",
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error?.code, "grocery_not_found");
  const confirmed = await requests.confirm(input);
  assert.equal(confirmed.status, 200);
  sql.exec(`WITH RECURSIVE sequence(number) AS (
    VALUES (1) UNION ALL SELECT number + 1 FROM sequence WHERE number < 60
  )
  INSERT INTO grocery_order_previews
    SELECT NULL, order_id, order_revision, selected, snapshot_hash, plans, waiting,
      generation, restore_nonce, state, created_at FROM grocery_order_previews, sequence;
  INSERT INTO grocery_freezes
    SELECT NULL, user_id, preview.order_id, preview.order_revision, preview.id,
      preview.snapshot_hash, preview.generation, preview.restore_nonce, 'released', '2025-12-31T00:00:00.000Z'
    FROM grocery_order_previews AS preview CROSS JOIN grocery_freezes WHERE preview.id > 1;`);
  const before = await read();
  const { freeze_id, plans } = confirmed.body;
  assert.deepEqual(
    before.map((freeze: { freeze_id: number }) => freeze.freeze_id),
    [freeze_id, ...Array.from({ length: 59 }, (_, index) => 61 - index)],
  );
  const runner_id = String(
    sql.scalar("SELECT runner_id FROM grocery_freeze_plans"),
  );
  assert.deepEqual(before[0], {
    freeze_id,
    order_revision: 1,
    state: "frozen",
    created_at: "2026-01-01T00:00:00.000Z",
    plans: [{ ...plans[0], runner_id, request: null }],
  });
  const stored = JSON.parse(
    String(sql.scalar("SELECT plan FROM grocery_freeze_plans")),
  );
  await grocery.executeReserved(userId, {
    mutation_id: runner_id,
    plan: stored,
  });
  const [after] = await read();
  assert.deepEqual(after.plans[0].request, {
    state: "completed",
    steps: [{ number: 1, kind: "stock_add", state: "confirmed" }],
  });
});

test("the reserved summary schema rejects private fields", () => {
  const freeze = reservedOrderOutput.shape.freezes.element;
  for (const fields of [{ generation: 1 }, { restore_nonce: "example" }]) {
    assert.equal(freeze.partial().safeParse(fields).success, false);
  }
  const plan = freeze.shape.plans.element.partial();
  assert.equal(plan.safeParse({ plan: "{}" }).success, false);
});

test("reserved read preserves the confirmed plan's line order", async (context) => {
  const { requests } = await fixture(context, true);
  const order = { ...identity, source_order_id: "grouped-order" };
  const mappedLine = (index: number) => ({
    ...orderLine(index, "1"),
    issuer_product_id: "sku-0",
    pack_text: "two tins",
  });
  await requests.post("", {
    ...orderPayload,
    ...order,
    lines: [mappedLine(1), mappedLine(0)],
  });
  const selection = {
    ...order,
    expected_revision: 1,
    line_ids: ["line-0", "line-1"],
  };
  const { body: preview } = await requests.post("/preview", selection);
  const confirmed = await requests.confirm({
    ...selection,
    snapshot_id: preview.snapshot_id,
    snapshot_hash: preview.snapshot_hash,
  });
  assert.equal(confirmed.status, 200);
  const lineIds = confirmed.body.plans[0].line_ids;
  assert.deepEqual(lineIds, ["line-1", "line-0"]);
  const reserved = await requests.post("/reserved", order);
  assert.equal(reserved.status, 200);
  assert.deepEqual(reserved.body.freezes[0].plans[0].line_ids, lineIds);
});

test("reserved read isolates the owner, order and runner in one transaction", async (context) => {
  const { database, drain, grocery, member, input, requests, sql, userId } =
    await fixture(context, true);
  const confirmed = await requests.confirm(input);
  assert.equal(confirmed.status, 200);
  const freezeId: number = confirmed.body.freeze_id;
  const ownerOrderId = Number(
    sql.scalar("SELECT order_id FROM grocery_freezes"),
  );
  const addOrder = sql.prepare(`INSERT INTO grocery_orders
    (user_id, issuer, source_order_id, payload_hash, created_at, updated_at)
    SELECT ?, issuer, ?, payload_hash, created_at, updated_at FROM grocery_orders WHERE id = ?`);
  const addLine = sql.prepare(`INSERT INTO grocery_order_lines
    (order_id, source_line_id, name, issuer_product_id, pack_text, delivered_micros, state, created_at, updated_at)
    SELECT ?, ?, name, issuer_product_id, pack_text, delivered_micros, 'frozen', created_at, updated_at
    FROM grocery_order_lines WHERE order_id = ? AND source_line_id = 'line-0'`);
  const addPreview = sql.prepare(`INSERT INTO grocery_order_previews
    SELECT NULL, ?, order_revision, selected, snapshot_hash, plans, waiting,
      generation, restore_nonce, state, created_at FROM grocery_order_previews
    WHERE id = (SELECT preview_id FROM grocery_freezes WHERE id = ?)`);
  const addFreeze = sql.prepare(`INSERT INTO grocery_freezes
    SELECT NULL, ?, order_id, order_revision, id, snapshot_hash, generation,
      restore_nonce, 'frozen', created_at FROM grocery_order_previews WHERE id = ?`);
  const addPlan = sql.prepare(`INSERT INTO grocery_freeze_plans
    SELECT ?, ?, plan_hash, plan, ? FROM grocery_freeze_plans
    WHERE freeze_id = ? AND number = 1`);
  const seedFreeze = (ownerId: number, orderId: number) => {
    const preview = addPreview.run(orderId, freezeId);
    return Number(
      addFreeze.run(ownerId, preview.lastInsertRowid).lastInsertRowid,
    );
  };
  const seedOrder = (ownerId: number, key: string) => {
    const orderId = Number(
      addOrder.run(ownerId, key, ownerOrderId).lastInsertRowid,
    );
    const lineId = Number(
      addLine.run(orderId, key, ownerOrderId).lastInsertRowid,
    );
    const freeze_id = seedFreeze(ownerId, orderId);
    const runner = newRunnerId();
    addPlan.run(freeze_id, 1, runner, freezeId);
    insertFreezeLine(database, {
      freeze_id,
      plan_number: 1,
      line_id: lineId,
      line_revision: 1,
    });
    return runner;
  };
  const stored = sql
    .prepare(
      "SELECT plan, runner_id FROM grocery_freeze_plans WHERE freeze_id = ?",
    )
    .get(freezeId) as { plan: string; runner_id: string };
  await grocery.executeReserved(userId, {
    mutation_id: stored.runner_id,
    plan: JSON.parse(stored.plan),
  });
  await drain();
  seedOrder(userId, "other-order");
  const memberId = member.user.id;
  const memberRunner = seedOrder(memberId, "member-order");
  seedFreeze(memberId, ownerOrderId);

  const foodId = sql
    .prepare(
      "INSERT INTO foods (user_id, name, provenance) VALUES (?, 'Member food', 'label')",
    )
    .run(memberId).lastInsertRowid;
  const addRequest = sql.prepare(`INSERT INTO grocery_requests
    SELECT NULL, ?, ?, plan_hash, plan, generation, url, username, restore_nonce,
      ?, food_fingerprint, 'open', created_at, updated_at
    FROM grocery_requests WHERE user_id = ? AND mutation_id = ?`);
  for (const runner of [memberRunner, stored.runner_id]) {
    addRequest.run(memberId, runner, foodId, userId, stored.runner_id);
  }

  const secondLine = Number(
    sql.scalar(
      "SELECT id FROM grocery_order_lines WHERE source_line_id = 'line-1'",
    ),
  );
  const thirdLine = Number(
    addLine.run(ownerOrderId, "line-2", ownerOrderId).lastInsertRowid,
  );
  addPlan.run(freezeId, 2, newRunnerId(), freezeId);
  insertFreezeLine(database, {
    freeze_id: freezeId,
    plan_number: 1,
    line_id: secondLine,
    line_revision: 1,
  });
  insertFreezeLine(database, {
    freeze_id: freezeId,
    plan_number: 2,
    line_id: thirdLine,
    line_revision: 1,
  });

  database.pragma("reverse_unordered_selects = ON");
  const scope = { freeze_ids: JSON.stringify([freezeId]) };
  assert.deepEqual(
    readOrderFreezePlans(database, scope).map(({ freeze_id, number }) => [
      freeze_id,
      number,
    ]),
    [
      [freezeId, 1],
      [freezeId, 2],
    ],
    "plans stay in scope and in plan order",
  );
  assert.deepEqual(
    readOrderFreezeLines(database, scope).map(
      ({ freeze_id, plan_number, source_line_id }) => [
        freeze_id,
        plan_number,
        source_line_id,
      ],
    ),
    [
      [freezeId, 1, "line-0"],
      [freezeId, 1, "line-1"],
      [freezeId, 2, "line-2"],
    ],
    "lines stay in scope and in confirmed order",
  );

  const snapshots: boolean[] = [];
  const prepare = database.prepare.bind(database);
  context.mock.method(database, "prepare", (statement: string) => {
    if (
      /FROM grocery_(orders|freezes|freeze_plans|freeze_lines|requests|steps)\b/.test(
        statement,
      )
    )
      snapshots.push(database.inTransaction);
    return prepare(statement);
  });
  const read = await requests.post("/reserved", identity);
  assert.equal(read.status, 200);
  const { freezes } = reservedOrderOutput.parse(read.body);
  assert.deepEqual(
    freezes.map(({ freeze_id }) => freeze_id),
    [freezeId],
    "only this owner's freeze for this order",
  );
  assert.equal(
    freezes[0]?.plans[0]?.request?.state,
    "completed",
    "the matching request belongs to the owner",
  );
  assert.deepEqual(
    snapshots,
    Array<boolean>(7).fill(true),
    "every reserved read shares a transaction",
  );
  const memberOrder = await requests.post("/reserved", {
    ...identity,
    source_order_id: "member-order",
  });
  assert.equal(
    memberOrder.status,
    404,
    "the owner cannot look up the member's order",
  );
});
