import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { canonical } from "../src/grocery/flow.ts";
import { confirmOrderOutput } from "../src/grocery/order-freeze.ts";
import { previewOrderOutput } from "../src/grocery/order-preview.ts";
import { verifyOrderSnapshot } from "../src/grocery/order-snapshots.ts";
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
import { grocy, json } from "./support/pantry-fake.ts";

const root = "/api/pantry/groceries/orders";
const productPath = "/objects/products/1";
const stale = "grocery_snapshot_stale";
const fail = (code: string, status = 409) => ({
  status,
  body: { error: { code } },
});
const lineIds = ["line-0", "line-1"];
const lines = [0, 1].map((index) => ({
  ...orderLine(index, "1"),
  pack_text: "two tins",
}));

async function fixture(
  context: Parameters<typeof mappingHarness>[0],
  freeze = true,
) {
  const harness = await mappingHarness(
    context,
    "access",
    enabled,
    freeze || undefined,
  );
  const { admin, database, grocery, userId } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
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
  const freezes = () =>
    database.prepare("SELECT count(*) FROM grocery_freezes").pluck().get();
  const checkState = (state: string) =>
    assert.equal(
      database
        .prepare(
          "SELECT state FROM grocery_order_previews ORDER BY id DESC LIMIT 1",
        )
        .pluck()
        .get(),
      state,
    );
  return { ...harness, post, record, approval, inspect, freezes, checkState };
}

test("confirmation stores only the re-derived plans and leaves waiting lines open", async (context) => {
  const { database, approval, post, inspect, checkState, grocery, userId } =
    await fixture(context);
  const input = await approval();
  const fresh = await verifyOrderSnapshot(
    {
      database,
      grocery,
      grocy,
      enabled,
      user_id: userId,
      timezone: "Asia/Kolkata",
      now: "2026-01-01T00:00:00.000Z",
      options: {},
    },
    input.snapshot_id,
    input.snapshot_hash,
  );
  const reply = await post("/confirm", input);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const output = confirmOrderOutput.parse(reply.body);
  const { plan, line_ids, plan_hash } = fresh.plans[0];
  assert.deepEqual(output, {
    freeze_id: 1,
    plans: [{ number: 1, line_ids, plan_hash }],
  });
  const stored = database
    .prepare<[], { runner_id: string; plan: string; plan_hash: string }>(
      "SELECT runner_id, plan, plan_hash FROM grocery_freeze_plans",
    )
    .all();
  assert.equal(stored.length, 1);
  assert.match(stored[0].runner_id, runnerIdPattern);
  assert.equal(stored[0].plan, canonical(plan));
  assert.equal(stored[0].plan_hash, plan_hash);
  assert.deepEqual(inspect(), [
    { state: "frozen", revision: 2 },
    { state: "open", revision: 1 },
  ]);
  assert.deepEqual(
    database.prepare("SELECT * FROM grocery_freeze_lines").all(),
    [{ freeze_id: 1, plan_number: 1, line_id: 1, line_revision: 2 }],
  );
  assert.equal(
    database.prepare("SELECT revision FROM grocery_orders").pluck().get(),
    1,
  );
  checkState("consumed");
  assert.deepEqual(await post("/confirm", input), fail(stale));
});

test("confirmation rejects invalid approvals and rolls back failed writes", async (context) => {
  const { database, approval, post, inspect, freezes, checkState, member } =
    await fixture(context);
  const input = await approval();
  const before = inspect();
  for (const [change, expected] of [
    [{ line_ids: ["line-0"] }, fail(stale)],
    [{ snapshot_hash: "0".repeat(64) }, fail(stale)],
  ] as const)
    assert.deepEqual(await post("/confirm", { ...input, ...change }), expected);
  database.exec(`
    INSERT INTO grocery_orders (id, user_id, issuer, source_order_id, revision, payload_hash, created_at, updated_at)
    SELECT id + 1, ${member.user.id}, issuer, source_order_id, revision, payload_hash, created_at, updated_at FROM grocery_orders
  `);
  database.exec("UPDATE grocery_order_previews SET order_id = 2");
  assert.deepEqual(
    await post("/confirm", input),
    fail("grocery_not_found", 404),
  );
  database.exec("UPDATE grocery_order_previews SET order_id = 1");
  for (const [table, code] of [
    ["grocery_order_lines", "grocery_order_changed"],
    ["grocery_order_previews", stale],
  ] as const) {
    database.exec(
      `CREATE TEMP TRIGGER refuse BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
    );
    assert.deepEqual(await post("/confirm", input), fail(code));
    database.exec("DROP TRIGGER refuse");
    assert.deepEqual(inspect(), before);
    checkState("active");
    assert.equal(freezes(), 0);
  }
  database.exec("UPDATE grocery_order_previews SET plans = '[]'");
  assert.deepEqual(await post("/confirm", input), fail(stale));
  assert.equal(freezes(), 0);
  checkState("active");
});

test("Grocy drift, restore and an amendment during a held read invalidate approvals", async (context) => {
  const { database, approval, post, routes, hold, freezes, checkState } =
    await fixture(context);
  const input = await approval();
  const product = routes["/objects/products/:id"] as object;
  routes[productPath] = { ...product, location_id: 5 };
  assert.deepEqual(await post("/confirm", input), fail(stale));
  delete routes[productPath];
  const nonce = database
    .prepare("SELECT nonce FROM grocery_restore_nonce")
    .pluck()
    .get();
  database.exec("UPDATE grocery_restore_nonce SET nonce = 'new-restore'");
  assert.deepEqual(
    await post("/confirm", input),
    fail("grocery_connection_changed"),
  );
  database.prepare("UPDATE grocery_restore_nonce SET nonce = ?").run(nonce);
  const paused = hold(productPath);
  const pending = post("/confirm", input);
  try {
    await paused.reached;
    assert.equal(
      (
        await post("/amend", {
          ...identity,
          expected_revision: 1,
          lines: [orderLine(1, "3")],
        })
      ).status,
      200,
    );
  } finally {
    paused.release();
  }
  assert.deepEqual(await pending, fail("grocery_order_changed"));
  assert.equal(freezes(), 0);
  checkState("active");
});

test("confirmation refuses open requests and unrequested freezes, including unreadable plans", async (context) => {
  const { database, approval, post, record, freezes, checkState } =
    await fixture(context);
  const input = await approval();
  const clone = database.prepare(`
    INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username,
      restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
    SELECT user_id, ?, plan_hash, plan, generation, url, username, restore_nonce, food_id,
      food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1
  `);
  clone.run(randomUUID());
  assert.deepEqual(
    await post("/confirm", input),
    fail("grocery_order_overlap"),
  );
  assert.equal(freezes(), 0);
  checkState("active");
  database.exec(
    "UPDATE grocery_requests SET state = 'completed' WHERE state = 'open'",
  );
  assert.equal((await post("/confirm", input)).status, 200);
  const other = { ...identity, source_order_id: "receipt-2" };
  await record(other);
  const next = await approval(other);
  assert.deepEqual(await post("/confirm", next), fail("grocery_order_overlap"));
  clone.run(
    database
      .prepare("SELECT runner_id FROM grocery_freeze_plans")
      .pluck()
      .get(),
  );
  assert.deepEqual(await post("/confirm", next), fail("grocery_order_overlap"));
  database.exec(
    "UPDATE grocery_requests SET state = 'completed' WHERE state = 'open'",
  );
  database
    .prepare(
      "INSERT INTO grocery_freeze_plans SELECT freeze_id, 2, plan_hash, '{}', ? FROM grocery_freeze_plans",
    )
    .run(newRunnerId());
  assert.deepEqual(await post("/confirm", next), fail("grocery_order_overlap"));
  assert.equal(freezes(), 1);
  checkState("active");
});

test("the default freeze flag refuses before any Grocy reads", async (context) => {
  const { calls, approval, post, freezes, checkState } = await fixture(
    context,
    false,
  );
  const input = await approval();
  const before = calls.length;
  assert.equal(linkedFreezeShipped, false);
  assert.deepEqual(
    await post("/confirm", input),
    fail("grocery_freeze_disabled"),
  );
  assert.equal(calls.length, before);
  assert.equal(freezes(), 0);
  checkState("active");
});

test("racing confirmations commit once and SQLite keeps the plan reservation", async (context) => {
  const { database, approval, post, hold, freezes } = await fixture(context);
  const input = await approval();
  const pause = hold(productPath);
  const first = post("/confirm", input);
  await pause.reached;
  const secondPause = hold(productPath);
  const second = post("/confirm", input);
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
  assert.throws(
    () =>
      database.exec(
        "INSERT INTO grocery_freezes SELECT id + 1, user_id, order_id, order_revision, preview_id, snapshot_hash, generation, restore_nonce, state, created_at FROM grocery_freezes",
      ),
    /UNIQUE/,
  );
  const insert = database.prepare(
    "INSERT INTO grocery_freeze_plans SELECT freeze_id, 2, plan_hash, plan, ? FROM grocery_freeze_plans",
  );
  assert.throws(() => insert.run(randomUUID()), /CHECK/);
  assert.throws(
    () =>
      insert.run(
        database
          .prepare("SELECT runner_id FROM grocery_freeze_plans")
          .pluck()
          .get(),
      ),
    /kept/,
  );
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
  assert.equal((await post("/confirm", await approval())).status, 200);
  assert.equal(
    database
      .prepare("SELECT count(*) FROM grocery_freeze_lines WHERE line_id = 1")
      .pluck()
      .get(),
    2,
  );
});

test("confirmation is available only to the browser owner", async (context) => {
  const harness = await fixture(context);
  const { member, app, userId, approval } = harness;
  const input = await approval();
  assert.deepEqual(
    await json(member, `${root}/confirm`, input),
    fail("forbidden", 403),
  );
  const headers = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  assert.equal(
    (
      await app.request(`${root}/confirm`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      })
    ).status,
    403,
  );
  const { tools } = await (
    await mcpSession(context, harness, userId)
  ).listTools();
  assert.ok(tools.every(({ name }) => name !== "confirm_grocery_order"));
  for (const mode of ["access", "fallback"] as const)
    assert.ok(
      agentOperationsFor(mode).every(
        ({ name }) => name !== "confirm_grocery_order",
      ),
    );
  assert.equal(isGroceryOperation("confirm_grocery_order"), true);
});
