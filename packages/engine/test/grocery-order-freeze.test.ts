import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { sha256 } from "../src/grocery/flow.ts";
import { confirmOrderOutput } from "../src/grocery/order-freeze.ts";
import { reservedOrderOutput } from "../src/grocery/order-reserved.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { isGroceryOperation } from "../src/pantry/egress.ts";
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
async function fixture(context: TestContext, flag?: boolean, grouped = false) {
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
  const lines = grouped
    ? [{ ...mapped, source_line_id: "line-1" }, mapped]
    : [mapped, orderLine(1)];
  await post("", { ...orderPayload, lines });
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
  const request = { method: "POST", headers, body: JSON.stringify(input) };
  const service = await setup.app.request(confirmPath, request);
  assert.equal(service.status, 403);
  assert.equal((await service.json()).error.code, "forbidden");
  const memberRead = await json(setup.member, reservedPath, identity);
  const serviceRead = await setup.app.request(reservedPath, {
    ...request,
    body: JSON.stringify(identity),
  });
  assert.deepEqual([memberRead.status, serviceRead.status], [403, 403]);
  const { tools } = await agent.listTools();
  const access = agentOperationsFor("access");
  const fallback = agentOperationsFor("fallback");
  for (const operation of ["confirm_grocery_order", "read_reserved_grocery"]) {
    const hasOperation = ({ name }: { name: string }) => name === operation;
    for (const catalog of [tools, access, fallback])
      assert.ok(!catalog.some(hasOperation), operation);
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
test("the disabled freeze override refuses before any Grocy reads", async (context) => {
  const setup = await fixture(context, false);
  const before = setup.calls.length;
  await setup.requests.refuse(setup.input, "grocery_freeze_disabled");
  const { count, state } = setup.sql;
  const observed = [setup.calls.length, count(), state()];
  assert.deepEqual(observed, [before, 0, "active"]);
  assert.equal(
    (await json(setup.member, confirmPath, setup.input)).status,
    403,
  );
});

test("the production freeze default accepts confirmation", async (context) => {
  const { requests, input } = await fixture(context);
  assert.equal((await requests.confirm(input)).status, 200);
});

test("reserved reads return ordered, private snapshots for the owner", async (context) => {
  const { database, drain, grocery, input, member, requests, sql, userId } =
    await fixture(context, true, true);
  const { prepare } = sql;
  const empty = await requests.post("/reserved", identity);
  assert.deepEqual([empty.status, empty.body], [200, { freezes: [] }]);
  const confirmed = await requests.confirm(input);
  assert.equal(confirmed.status, 200);
  const freezeId: number = confirmed.body.freeze_id;
  const memberId = member.user.id;
  const otherOrder = { ...identity, source_order_id: "other-order" };
  const orderId = sql.scalar("SELECT id FROM grocery_orders");
  const addOrder =
    prepare(`INSERT INTO grocery_orders (user_id, issuer, source_order_id, payload_hash, created_at, updated_at)
    SELECT ?, issuer, ?, payload_hash, created_at, updated_at FROM grocery_orders WHERE id = ?`);
  const key = otherOrder.source_order_id;
  const otherId = addOrder.run(memberId, key, orderId).lastInsertRowid;
  const copyPreview = prepare(`INSERT INTO grocery_order_previews
    SELECT NULL, ?, order_revision, selected, snapshot_hash, plans, waiting, generation, restore_nonce, state, created_at
    FROM grocery_order_previews WHERE id = ?`);
  const copyFreeze = prepare(`INSERT INTO grocery_freezes
    SELECT NULL, ?, order_id, order_revision, id, snapshot_hash, generation, restore_nonce, 'released', '2025-12-31'
    FROM grocery_order_previews WHERE id = ?`);
  const seed = (owner: number, order: unknown) => {
    const preview = copyPreview.run(order, input.snapshot_id);
    return copyFreeze.run(owner, preview.lastInsertRowid).lastInsertRowid;
  };
  const older = Array.from({ length: 60 }, () => Number(seed(userId, orderId)));
  const expectedIds = [freezeId, ...older.reverse().slice(0, 59)];
  seed(memberId, orderId);
  const unrelated = seed(userId, otherId);
  const stored = prepare("SELECT plan, runner_id FROM grocery_freeze_plans");
  const row = stored.get() as { plan: string; runner_id: string };
  const copyPlan =
    prepare(`INSERT INTO grocery_freeze_plans SELECT ?, ?, plan_hash, plan, ?
    FROM grocery_freeze_plans WHERE freeze_id = ? AND number = 1`);
  copyPlan.run(unrelated, 1, newRunnerId(), freezeId);
  copyPlan.run(freezeId, 2, newRunnerId(), freezeId);
  prepare(`INSERT INTO grocery_freeze_lines SELECT ?, plan_number, line_id, line_revision
    FROM grocery_freeze_lines WHERE freeze_id = ?`).run(unrelated, freezeId);
  const addLine = prepare(`INSERT INTO grocery_order_lines
    (order_id, source_line_id, name, issuer_product_id, pack_text, delivered_micros, state, created_at, updated_at)
    SELECT order_id, ?, name, issuer_product_id, pack_text, delivered_micros, state, created_at, updated_at
    FROM grocery_order_lines WHERE order_id = ? AND source_line_id = ?`);
  const thirdLine = addLine.run("line-2", orderId, "line-0").lastInsertRowid;
  const attach = prepare(
    "INSERT INTO grocery_freeze_lines VALUES (?, ?, ?, ?)",
  );
  attach.run(freezeId, 2, thirdLine, 1);
  database.pragma("reverse_unordered_selects = ON");
  const scope = { freeze_ids: JSON.stringify([freezeId]) };
  const planKeys = readOrderFreezePlans(database, scope).map(
    (plan) => `${plan.freeze_id}:${plan.number}`,
  );
  assert.deepEqual(planKeys, [`${freezeId}:1`, `${freezeId}:2`]);
  const lineIds = ["line-1", "line-0"];
  const frozenLines = readOrderFreezeLines(database, scope);
  assert.deepEqual(
    frozenLines.map((line) => [line.plan_number, line.source_line_id]),
    [
      [1, "line-1"],
      [1, "line-0"],
      [2, "line-2"],
    ],
  );
  assert.ok(frozenLines.every((line) => line.freeze_id === freezeId));
  const read = async () => {
    const { status, body } = await requests.post("/reserved", identity);
    assert.equal(status, 200);
    const wire = JSON.stringify(body);
    assert.doesNotMatch(wire, /"(plan|generation|restore_nonce)":/);
    const { freezes } = body;
    const ids = freezes.map(
      ({ freeze_id }: { freeze_id: number }) => freeze_id,
    );
    assert.deepEqual(ids, expectedIds);
    return freezes[0];
  };
  const { plans, ...summary } = await read();
  assert.deepEqual(summary, {
    freeze_id: freezeId,
    order_revision: 1,
    state: "frozen",
    created_at: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(
    plans.map((plan: { number: number; line_ids: string[] }) => [
      plan.number,
      plan.line_ids,
    ]),
    [
      [1, lineIds],
      [2, ["line-2"]],
    ],
  );
  assert.deepEqual(confirmed.body.plans[0].line_ids, lineIds);
  assert.deepEqual(plans[0], {
    ...confirmed.body.plans[0],
    line_ids: lineIds,
    runner_id: row.runner_id,
    request: null,
  });
  const freezeSchema = reservedOrderOutput.shape.freezes.element;
  for (const fields of [{ generation: 1 }, { restore_nonce: "example" }]) {
    assert.equal(freezeSchema.partial().safeParse(fields).success, false);
  }
  const planSchema = freezeSchema.shape.plans.element.partial();
  assert.equal(planSchema.safeParse({ plan: "{}" }).success, false);
  const execution = { mutation_id: row.runner_id, plan: JSON.parse(row.plan) };
  await grocery.executeReserved(userId, execution);
  await drain();
  const addFood = prepare(`INSERT INTO foods (user_id, name, provenance)
    VALUES (?, 'Member food', 'label')`);
  const foodId = addFood.run(memberId).lastInsertRowid;
  const copyRequest = prepare(`INSERT INTO grocery_requests
    SELECT NULL, ?, mutation_id, plan_hash, plan, generation, url, username, restore_nonce,
      ?, food_fingerprint, 'open', created_at, updated_at
    FROM grocery_requests WHERE user_id = ? AND mutation_id = ?`);
  copyRequest.run(memberId, foodId, userId, row.runner_id);
  const snapshots: boolean[] = [];
  context.mock.method(database, "prepare", (statement: string) => {
    if (statement.includes("FROM grocery_"))
      snapshots.push(database.inTransaction);
    return prepare(statement);
  });
  assert.deepEqual((await read()).plans[0].request, {
    state: "completed",
    steps: [{ number: 1, kind: "stock_add", state: "confirmed" }],
  });
  assert.deepEqual(snapshots, Array<boolean>(7).fill(true));
  const absent = { ...identity, source_order_id: "missing-order" };
  for (const order of [otherOrder, absent]) {
    const missing = await requests.post("/reserved", order);
    assert.deepEqual(
      [missing.status, missing.body.error?.code],
      [404, "grocery_not_found"],
    );
  }
});
