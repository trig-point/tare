import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { sha256 } from "../src/grocery/flow.ts";
import { confirmOrderOutput } from "../src/grocery/order-freeze.ts";
import { linkedFreezeShipped } from "../src/grocery/orders.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { isGroceryOperation } from "../src/pantry/egress.ts";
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
const path = `${root}/confirm`;
const productPath = "/objects/products/1";
const stale = "grocery_snapshot_stale";
const overlap = "grocery_order_overlap";

async function fixture(context: TestContext, flag?: boolean) {
  const harness = await mappingHarness(context, "access", enabled, flag);
  const { admin, database, grocery, userId } = harness;
  const exec = database.exec.bind(database);
  const prepare = (sql: string) => database.prepare(sql);
  const scalar = (sql: string) => prepare(sql).pluck().get();
  const post = (suffix: string, input: unknown) =>
    json(admin, root + suffix, input);
  const confirm = (input: unknown) => json(admin, path, input);
  const refuse = async (input: unknown, code: string, status = 409) => {
    const expected = { status, body: { error: { code } } };
    assert.deepEqual(await confirm(input), expected);
  };
  const line_ids = ["line-0", "line-1"];
  const approve = async (key = identity) => {
    const input = { ...key, expected_revision: 1, line_ids };
    const { status, body } = await post("/preview", input);
    assert.equal(status, 200);
    const { snapshot_id, snapshot_hash } = body;
    assert.ok(snapshot_id && snapshot_hash);
    return { ...input, snapshot_id, snapshot_hash };
  };
  const record = async (key = identity) => {
    const mapped = { ...orderLine(0, "1"), pack_text: "two tins" };
    const lines = [mapped, orderLine(1, "1")];
    const reply = await post("", { ...orderPayload, ...key, lines });
    assert.equal(reply.status, 200);
    return approve(key);
  };
  const mapping = await harness.complete();
  const key = { ...storeKey, issuer: identity.issuer, productId: "sku-0" };
  grocery.saveMapping(userId, { ...mapping, key });
  const input = await record();
  const count = () => scalar("SELECT count(*) FROM grocery_freezes");
  const state = () =>
    scalar(
      "SELECT state FROM grocery_order_previews WHERE id = (SELECT max(id) FROM grocery_order_previews)",
    );
  const sql = { exec, scalar, prepare, count, state };
  const requests = { post, confirm, refuse, approve, record, input };
  return { ...harness, sql, requests };
}

test("confirmation refuses open requests and unrequested freezes", async (context) => {
  const setup = await fixture(context, true);
  const { exec, scalar, prepare, count, state } = setup.sql;
  const { input, refuse, confirm, record, approve } = setup.requests;
  const clone =
    prepare(`INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username,
      restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
    SELECT user_id, ?, plan_hash, plan, generation, url, username, restore_nonce, food_id,
      food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1`);
  const finish = "UPDATE grocery_requests SET state = 'completed' WHERE id = ?";
  const ordinary = clone.run(randomUUID());
  await refuse(input, overlap);
  prepare(finish).run(ordinary.lastInsertRowid);
  const preview = String(scalar("SELECT plans FROM grocery_order_previews"));
  exec("UPDATE grocery_order_previews SET plans = '[]'");
  await refuse(input, stale);
  assert.equal(count(), 0);
  prepare("UPDATE grocery_order_previews SET plans = ?").run(preview);
  const agent = await mcpSession(context, setup, setup.userId);
  const claims = { sub: "", common_name: "example-agent" };
  const headers = assertionHeader(await signAccessToken(claims));
  const request = { method: "POST", headers, body: JSON.stringify(input) };
  const service = await setup.app.request(path, request);
  assert.equal(service.status, 403);
  assert.equal((await service.json()).error.code, "forbidden");
  const operation = "confirm_grocery_order";
  assert.ok(
    !(await agent.listTools()).tools.some(({ name }) => name === operation),
  );
  for (const mode of ["access", "fallback"] as const)
    assert.ok(agentOperationsFor(mode).every(({ name }) => name !== operation));
  assert.ok(isGroceryOperation(operation));

  const firstRead = setup.hold(productPath);
  const first = confirm(input);
  await firstRead.reached;
  const reply = await confirm(input).finally(firstRead.release);
  assert.equal(reply.status, 200);
  assert.equal((await first).status, 409);
  assert.equal(count(), 1);
  const plan = String(scalar("SELECT plan FROM grocery_freeze_plans"));
  assert.deepEqual(confirmOrderOutput.parse(reply.body), {
    freeze_id: 1,
    plans: [{ number: 1, line_ids: ["line-0"], plan_hash: sha256(plan) }],
  });
  assert.equal(plan, JSON.parse(preview)[0].plan);
  const runner = String(scalar("SELECT runner_id FROM grocery_freeze_plans"));
  assert.match(runner, runnerIdPattern);
  const orderLines =
    "SELECT state || revision FROM grocery_order_lines ORDER BY id";
  assert.deepEqual(prepare(orderLines).pluck().all(), ["frozen2", "open1"]);
  const revision =
    "SELECT line_revision FROM grocery_freeze_lines WHERE line_id = 1";
  assert.equal(scalar(revision), 2);
  assert.equal(scalar("SELECT revision FROM grocery_orders"), 1);
  assert.equal(state(), "consumed");
  await refuse(input, stale);
  const next = await record({ ...identity, source_order_id: "receipt-2" });
  await refuse(next, overlap);
  const reserved = clone.run(runner);
  await refuse(next, overlap);
  prepare(finish).run(reserved.lastInsertRowid);
  const insert = prepare(`INSERT INTO grocery_freeze_plans
    SELECT freeze_id, 2, plan_hash, ?, ? FROM grocery_freeze_plans`);
  assert.throws(() => insert.run(plan, randomUUID()), /CHECK/);
  assert.throws(() => insert.run(plan, runner), /kept/);
  insert.run("{}", newRunnerId());
  await refuse(next, overlap);
  assert.deepEqual([count(), state()], [1, "active"]);
  const duplicate = `INSERT INTO grocery_freezes SELECT id + 1, user_id, order_id, order_revision,
    preview_id, snapshot_hash, generation, restore_nonce, state, created_at FROM grocery_freezes`;
  for (const [sql, error] of [
    [duplicate, /UNIQUE/],
    ["UPDATE grocery_freeze_plans SET plan = '{}'", /immutable/],
    ["DELETE FROM grocery_freeze_plans", /kept/],
  ] as const)
    assert.throws(() => exec(sql), error);
  exec("UPDATE grocery_freezes SET state = 'released'");
  exec("UPDATE grocery_order_lines SET state = 'open' WHERE id = 1");
  assert.equal((await confirm(await approve())).status, 200);
  assert.equal(count(), 2);
  const links = "SELECT count(*) FROM grocery_freeze_lines WHERE line_id = 1";
  assert.equal(scalar(links), 2);
});

test("confirmation rejects invalid approvals and rolls back failed writes", async (context) => {
  const setup = await fixture(context, true);
  const { exec, scalar, prepare, count, state } = setup.sql;
  const { input, refuse, post } = setup.requests;
  await refuse({ ...input, line_ids: ["line-0"] }, stale);
  await refuse({ ...input, snapshot_hash: "0".repeat(64) }, stale);
  const clone = prepare(`
    INSERT INTO grocery_orders (id, user_id, issuer, source_order_id, revision, payload_hash, created_at, updated_at)
    SELECT id + 1, ?, issuer, source_order_id, revision, payload_hash, created_at, updated_at FROM grocery_orders
  `);
  clone.run(setup.member.user.id);
  exec("UPDATE grocery_order_previews SET order_id = 2");
  await refuse(input, "grocery_not_found", 404);
  exec("UPDATE grocery_order_previews SET order_id = 1");
  for (const [table, code] of [
    ["grocery_order_lines", "grocery_order_changed"],
    ["grocery_order_previews", stale],
  ] as const) {
    exec(
      `CREATE TEMP TRIGGER refuse BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
    );
    await refuse(input, code);
    exec("DROP TRIGGER refuse");
  }
  const revision = scalar("SELECT max(revision) FROM grocery_order_lines");
  assert.deepEqual([count(), state(), revision], [0, "active", 1]);
  const { routes, hold } = setup;
  exec("UPDATE grocery_order_lines SET revision = 2 WHERE id = 1");
  await refuse(input, stale);
  exec("UPDATE grocery_order_lines SET revision = 1 WHERE id = 1");
  const product = routes["/objects/products/:id"] as object;
  routes[productPath] = { ...product, location_id: 5 };
  await refuse(input, stale);
  delete routes[productPath];
  const nonce = scalar("SELECT nonce FROM grocery_restore_nonce");
  const restore = prepare("UPDATE grocery_restore_nonce SET nonce = ?");
  restore.run("new-restore");
  await refuse(input, "grocery_connection_changed");
  restore.run(nonce);
  const pause = hold(productPath);
  const pending = refuse(input, "grocery_order_changed");
  await pause.reached;
  try {
    const lines = [orderLine(1, "3")];
    const change = { ...identity, expected_revision: 1, lines };
    assert.equal((await post("/amend", change)).status, 200);
  } finally {
    pause.release();
  }
  await pending;
  assert.deepEqual([count(), state()], [0, "active"]);
});

test("the default freeze flag refuses before any Grocy reads", async (context) => {
  const setup = await fixture(context);
  const { input } = setup.requests;
  const before = setup.calls.length;
  assert.equal(linkedFreezeShipped, false);
  await setup.requests.refuse(input, "grocery_freeze_disabled");
  const { count, state } = setup.sql;
  assert.equal(setup.calls.length, before);
  assert.deepEqual([count(), state()], [0, "active"]);
  assert.equal((await json(setup.member, path, input)).status, 403);
});
