import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { groceryPlan, sha256 } from "../src/grocery/flow.ts";
import { confirmOrderOutput } from "../src/grocery/order-freeze.ts";
import { previewOrderOutput } from "../src/grocery/order-preview.ts";
import { linkedFreezeShipped } from "../src/grocery/orders.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { isGroceryOperation } from "../src/pantry/egress.ts";
import {
  assertionHeader,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { mappingHarness } from "./support/grocery-mappings.ts";
import {
  enabled,
  identity,
  orderLine,
  orderPayload,
} from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const root = "/api/pantry/groceries/orders";
const productPath = "/objects/products/1";
const stale = "grocery_snapshot_stale";

const lineIds = ["line-0", "line-1"];
const lines = [0, 1].map((index) => ({
  ...orderLine(index, "1"),
  pack_text: "two tins",
}));

async function fixture(
  context: Parameters<typeof mappingHarness>[0],
  freeze = true,
) {
  const flag = freeze || undefined;
  const harness = await mappingHarness(context, "access", enabled, flag);
  const { admin, database, grocery, userId } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const confirm = (input: unknown) => post("/confirm", input);
  const refused = async (input: unknown, code: string, status = 409) =>
    assert.deepEqual(await confirm(input), {
      status,
      body: { error: { code } },
    });
  const scalar = (sql: string) => database.prepare(sql).pluck().get();
  const record = async (key = identity) =>
    assert.equal(
      (await post("", { ...orderPayload, ...key, lines })).status,
      200,
    );
  await record();
  grocery.saveMapping(userId, {
    ...(await harness.complete()),
    key: { kind: "store", issuer: identity.issuer, productId: "sku-0" },
  });
  const approval = async (key = identity) => {
    const input = { ...key, expected_revision: 1, line_ids: lineIds };
    const { status, body } = await post("/preview", input);
    assert.equal(status, 200, JSON.stringify(body));
    const { snapshot_id, snapshot_hash } = previewOrderOutput.parse(body);
    assert.ok(snapshot_id && snapshot_hash);
    return { ...input, snapshot_id, snapshot_hash };
  };
  const inspect = () =>
    database
      .prepare("SELECT state, revision FROM grocery_order_lines ORDER BY id")
      .all();
  const freezes = () => scalar("SELECT count(*) FROM grocery_freezes");
  const checkState = (state: string) => {
    const sql =
      "SELECT state FROM grocery_order_previews ORDER BY id DESC LIMIT 1";
    assert.equal(scalar(sql), state);
  };
  return {
    ...harness,
    post,
    confirm,
    refused,
    scalar,
    record,
    approval,
    inspect,
    freezes,
    checkState,
  };
}

test("confirmation stores only the re-derived plans and leaves waiting lines open", async (context) => {
  const setup = await fixture(context);
  const { database, approval, confirm, inspect, checkState, scalar, refused } =
    setup;
  const input = await approval();
  const preview = scalar("SELECT plans FROM grocery_order_previews");
  const reply = await confirm(input);
  assert.equal(reply.status, 200);
  const output = confirmOrderOutput.parse(reply.body);
  const [plan] = output.plans;
  assert.ok(plan);
  const { plan_hash } = plan;
  assert.deepEqual(output, {
    freeze_id: 1,
    plans: [{ number: 1, line_ids: ["line-0"], plan_hash }],
  });
  const text = String(scalar("SELECT plan FROM grocery_freeze_plans"));
  const parsed = groceryPlan.parse(JSON.parse(text));
  assert.deepEqual([parsed.barcode, parsed.overlaps], [null, []]);
  assert.equal(sha256(text), plan_hash);
  assert.equal(JSON.parse(String(preview))[0].plan, text);
  const reserved = String(scalar("SELECT runner_id FROM grocery_freeze_plans"));
  assert.match(reserved, runnerIdPattern);
  assert.deepEqual(inspect(), [
    { state: "frozen", revision: 2 },
    { state: "open", revision: 1 },
  ]);
  const links = database.prepare("SELECT * FROM grocery_freeze_lines").all();
  assert.deepEqual(links, [
    { freeze_id: 1, plan_number: 1, line_id: 1, line_revision: 2 },
  ]);
  assert.equal(scalar("SELECT revision FROM grocery_orders"), 1);
  checkState("consumed");
  await refused(input, stale);
});

test("confirmation rejects invalid approvals and rolls back failed writes", async (context) => {
  const { database, approval, refused, inspect, freezes, checkState, member } =
    await fixture(context);
  const input = await approval();
  const before = inspect();
  await refused({ ...input, line_ids: ["line-0"] }, stale);
  await refused({ ...input, snapshot_hash: "0".repeat(64) }, stale);
  database
    .prepare(`
    INSERT INTO grocery_orders (id, user_id, issuer, source_order_id, revision, payload_hash, created_at, updated_at)
    SELECT id + 1, ?, issuer, source_order_id, revision, payload_hash, created_at, updated_at FROM grocery_orders
  `)
    .run(member.user.id);
  database.exec("UPDATE grocery_order_previews SET order_id = 2");
  await refused(input, "grocery_not_found", 404);
  database.exec("UPDATE grocery_order_previews SET order_id = 1");
  for (const [table, code] of [
    ["grocery_order_lines", "grocery_order_changed"],
    ["grocery_order_previews", stale],
  ] as const) {
    database.exec(
      `CREATE TEMP TRIGGER refuse BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
    );
    await refused(input, code);
    database.exec("DROP TRIGGER refuse");
    assert.deepEqual(inspect(), before);
    checkState("active");
    assert.equal(freezes(), 0);
  }
  database.exec("UPDATE grocery_order_previews SET plans = '[]'");
  await refused(input, stale);
  assert.equal(freezes(), 0);
  checkState("active");
});

test("Grocy drift, restore and an amendment during a held read invalidate approvals", async (context) => {
  const {
    database,
    approval,
    post,
    confirm,
    refused,
    scalar,
    routes,
    hold,
    freezes,
    checkState,
  } = await fixture(context);
  const input = await approval();
  const revision = database.prepare(
    "UPDATE grocery_order_lines SET revision = ? WHERE id = 1",
  );
  revision.run(2);
  await refused(input, stale);
  revision.run(1);
  const product = routes["/objects/products/:id"] as object;
  routes[productPath] = { ...product, location_id: 5 };
  await refused(input, stale);
  delete routes[productPath];
  const nonce = scalar("SELECT nonce FROM grocery_restore_nonce");
  database.exec("UPDATE grocery_restore_nonce SET nonce = 'new-restore'");
  await refused(input, "grocery_connection_changed");
  database.prepare("UPDATE grocery_restore_nonce SET nonce = ?").run(nonce);
  const paused = hold(productPath);
  const pending = confirm(input);
  try {
    await paused.reached;
    const change = {
      ...identity,
      expected_revision: 1,
      lines: [orderLine(1, "3")],
    };
    assert.equal((await post("/amend", change)).status, 200);
  } finally {
    paused.release();
  }
  assert.equal((await pending).body.error.code, "grocery_order_changed");
  assert.equal(freezes(), 0);
  checkState("active");
});

test("confirmation refuses open requests and unrequested freezes, including unreadable plans", async (context) => {
  const {
    database,
    approval,
    confirm,
    refused,
    scalar,
    record,
    freezes,
    checkState,
  } = await fixture(context);
  const input = await approval();
  const clone = database.prepare(`
    INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username,
      restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
    SELECT user_id, ?, plan_hash, plan, generation, url, username, restore_nonce, food_id,
      food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1
  `);
  clone.run(randomUUID());
  await refused(input, "grocery_order_overlap");
  assert.equal(freezes(), 0);
  checkState("active");
  const finish = () =>
    database.exec(
      "UPDATE grocery_requests SET state = 'completed' WHERE state = 'open'",
    );
  finish();
  assert.equal((await confirm(input)).status, 200);
  const other = { ...identity, source_order_id: "receipt-2" };
  await record(other);
  const next = await approval(other);
  await refused(next, "grocery_order_overlap");
  clone.run(scalar("SELECT runner_id FROM grocery_freeze_plans"));
  await refused(next, "grocery_order_overlap");
  finish();
  database
    .prepare(
      "INSERT INTO grocery_freeze_plans SELECT freeze_id, 2, plan_hash, '{}', ? FROM grocery_freeze_plans",
    )
    .run(newRunnerId());
  await refused(next, "grocery_order_overlap");
  assert.equal(freezes(), 1);
  checkState("active");
});

test("the default freeze flag refuses before any Grocy reads", async (context) => {
  const { calls, approval, refused, freezes, checkState } = await fixture(
    context,
    false,
  );
  const input = await approval();
  const before = calls.length;
  assert.equal(linkedFreezeShipped, false);
  await refused(input, "grocery_freeze_disabled");
  assert.equal(calls.length, before);
  assert.equal(freezes(), 0);
  checkState("active");
});

test("racing confirmations commit once and SQLite keeps the plan reservation", async (context) => {
  const { database, approval, confirm, hold, freezes, scalar } =
    await fixture(context);
  const input = await approval();
  const pause = hold(productPath);
  const first = confirm(input);
  await pause.reached;
  const secondPause = hold(productPath);
  const second = confirm(input);
  try {
    await secondPause.reached;
  } finally {
    pause.release();
    secondPause.release();
  }
  assert.deepEqual(
    (await Promise.all([first, second])).map(({ status }) => status).sort(),
    [200, 409],
  );
  assert.equal(freezes(), 1);
  const duplicate =
    "INSERT INTO grocery_freezes SELECT id + 1, user_id, order_id, order_revision, preview_id, snapshot_hash, generation, restore_nonce, state, created_at FROM grocery_freezes";
  assert.throws(() => database.exec(duplicate), /UNIQUE/);
  const insert = database.prepare(
    "INSERT INTO grocery_freeze_plans SELECT freeze_id, 2, plan_hash, plan, ? FROM grocery_freeze_plans",
  );
  assert.throws(() => insert.run(randomUUID()), /CHECK/);
  const reserved = scalar("SELECT runner_id FROM grocery_freeze_plans");
  assert.throws(() => insert.run(reserved), /kept/);
  assert.throws(
    () => database.exec("UPDATE grocery_freeze_plans SET plan = '{}'"),
    /immutable/,
  );
  assert.throws(
    () => database.exec("DELETE FROM grocery_freeze_plans"),
    /kept/,
  );
  database.exec("UPDATE grocery_freezes SET state = 'released'");
  database.exec(
    "UPDATE grocery_order_lines SET state = 'open' WHERE state = 'frozen'",
  );
  assert.equal((await confirm(await approval())).status, 200);
  assert.equal(
    scalar("SELECT count(*) FROM grocery_freeze_lines WHERE line_id = 1"),
    2,
  );
});

test("confirmation is available only to the browser owner", async (context) => {
  const harness = await fixture(context);
  const { member, app, userId, approval } = harness;
  const input = await approval();
  const suffix = "/confirm";
  const path = root + suffix;
  const memberReply = await json(member, path, input);
  assert.equal(memberReply.status, 403);
  const token = await signAccessToken({
    sub: "",
    common_name: "example-agent",
  });
  const service = await app.request(path, {
    method: "POST",
    headers: assertionHeader(token),
    body: JSON.stringify(input),
  });
  assert.equal(service.status, 403);
  const agent = await mcpSession(context, harness, userId);
  const { tools } = await agent.listTools();
  const operation = "confirm_grocery_order";
  assert.ok(tools.every(({ name }) => name !== operation));
  for (const mode of ["access", "fallback"] as const)
    assert.ok(agentOperationsFor(mode).every(({ name }) => name !== operation));
  assert.equal(isGroceryOperation(operation), true);
});
