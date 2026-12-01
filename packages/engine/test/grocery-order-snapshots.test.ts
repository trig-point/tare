import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { canonical, groceryPlan, sha256 } from "../src/grocery/flow.ts";
import {
  derivePreview,
  previewOrderOutput,
} from "../src/grocery/order-preview.ts";
import { connection } from "../src/grocery/order-setups.ts";
import { verifyOrderSnapshot } from "../src/grocery/order-snapshots.ts";
import { agentOperationsFor, operations } from "../src/operations/index.ts";
import { isGroceryOperation } from "../src/pantry/egress.ts";
import { mappingHarness } from "./support/grocery-mappings.ts";
import {
  enabled,
  identity,
  orderLine,
  orderPayload,
} from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";

const resetPath = "/api/pantry/connection/reset";
const root = "/api/pantry/groceries/orders";
const input = (revision = 1, ...line_ids: string[]) => ({
  ...identity,
  expected_revision: revision,
  line_ids: line_ids.length ? line_ids : ["line-0"],
});

async function fixture(testContext: Parameters<typeof mappingHarness>[0]) {
  const harness = await mappingHarness(testContext, "access", enabled);
  const { admin, database, grocery, userId, complete } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const mapped = { ...orderLine(0, "1"), pack_text: "two tins" };
  const lines = [mapped, orderLine(1, "2")];
  assert.equal((await post("", { ...orderPayload, lines })).status, 200);
  grocery.saveMapping(userId, {
    ...(await complete()),
    key: { kind: "store", issuer: identity.issuer, productId: "sku-0" },
  });
  const context = {
    database,
    grocery,
    grocy,
    enabled,
    user_id: userId,
    timezone: "Asia/Kolkata",
    now: "2026-01-01T00:00:00.000Z",
    options: {},
  };
  const preview = async (selection = input()) => {
    const response = await post("/preview", selection);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return previewOrderOutput.parse(response.body);
  };
  const id = async () => {
    const { snapshot_id } = await preview();
    assert.ok(snapshot_id);
    return snapshot_id;
  };
  const rows = () =>
    database.prepare("SELECT * FROM grocery_order_previews ORDER BY id").all();
  const states = () => rows().map((row) => (row as { state: string }).state);
  const edit = {
    ...identity,
    expected_revision: 1,
    lines: [orderLine(1, "3")],
  };
  const amend = async () =>
    assert.equal((await post("/amend", edit)).status, 200);
  return { ...harness, context, preview, post, id, rows, states, amend };
}

test("snapshots persist, replay and supersede", async (testContext) => {
  const { context, database, preview, rows, states, amend } =
    await fixture(testContext);
  const first = await preview();
  assert.ok(first.snapshot_id, JSON.stringify(first.waiting));
  const { snapshot_hash } = await derivePreview(context, input());
  assert.equal(first.snapshot_hash, snapshot_hash);
  const pair = connection(context);
  const [row] = rows();
  assert.partialDeepStrictEqual(row, {
    ...pair,
    id: first.snapshot_id,
    order_revision: 1,
    snapshot_hash,
    selected: '["line-0"]',
    state: "active",
    created_at: context.now,
  });
  assert.deepEqual(await preview(), first);
  assert.equal(rows().length, 1);
  const duplicate = `
    INSERT INTO grocery_order_previews
      SELECT id + 1, order_id, order_revision, selected, snapshot_hash, plans,
        waiting, generation, restore_nonce, state, created_at FROM grocery_order_previews
  `;
  assert.throws(() => database.exec(duplicate), /UNIQUE constraint failed/);
  const second = await preview(input(1, "line-1", "line-0"));
  assert.notEqual(second.snapshot_id, first.snapshot_id);
  assert.deepEqual(states(), ["superseded", "active"]);
  await amend();
  assert.ok((await preview(input(2))).snapshot_id);
  assert.deepEqual(states(), ["superseded", "superseded", "active"]);
  for (const { summary } of first.plans)
    assert.equal(groceryPlan.safeParse(summary).success, false);
});

test("verified handoff is owner scoped and checks stored content and fresh evidence", async (testContext) => {
  const { context, database, id, states, member } = await fixture(testContext);
  const snapshotId = await id();
  const verified = await verifyOrderSnapshot(context, snapshotId);
  const fresh = await derivePreview(context, input());
  assert.deepEqual(verified.selected, ["line-0"]);
  assert.deepEqual(verified.waiting, []);
  assert.equal(verified.order_id, fresh.order.id);
  assert.equal(verified.snapshot_hash, fresh.snapshot_hash);
  const [plan] = verified.plans;
  assert.ok(plan);
  assert.deepEqual(plan.plan, fresh.kept[0]?.plan);
  assert.deepEqual(plan.line_ids, ["line-0"]);
  assert.equal(plan.plan_hash, sha256(canonical(plan.plan)));
  const verify = (id = snapshotId) => verifyOrderSnapshot(context, id);
  const other = { ...context, user_id: member.user.id };
  const missing = { code: "grocery_not_found" };
  await assert.rejects(verify(snapshotId + 1), missing);
  await assert.rejects(verifyOrderSnapshot(other, snapshotId), missing);
  const stale = () => assert.rejects(verify(), /grocery_snapshot_stale/);
  const record = database.prepare(
    "UPDATE grocery_order_previews SET plans = ?",
  );
  record.run(JSON.stringify([{ ...plan, plan: "{" }]));
  await stale();
  record.run(JSON.stringify([{ ...plan, plan: canonical(plan.plan) }]));
  const revise = database.prepare(
    "UPDATE grocery_order_lines SET revision = ?",
  );
  revise.run(2);
  await stale();
  revise.run(1);
  database.exec(
    "UPDATE grocery_mappings SET details = json_set(details, '$.stockPerUnitMicros', 3000000)",
  );
  await stale();
  assert.deepEqual(states(), ["active"]);
  assert.notEqual(await id(), snapshotId);
  assert.deepEqual(states(), ["superseded", "active"]);
});

test("verified handoff refuses stale revisions, restores and retired rows independently", async (testContext) => {
  const { context, database, id, amend } = await fixture(testContext);
  const snapshotId = await id();
  const verify = () => verifyOrderSnapshot(context, snapshotId);
  await amend();
  await assert.rejects(verify(), { code: "grocery_order_changed" });
  database.exec("UPDATE grocery_restore_nonce SET nonce = 'next-restore'");
  await assert.rejects(verify(), { code: "grocery_connection_changed" });
  database.exec("UPDATE grocery_order_previews SET state = 'superseded'");
  await assert.rejects(verify(), { code: "grocery_snapshot_stale" });
});

test("refused reset preserves snapshots and successful reset retires them", async (testContext) => {
  const { admin, id, states, database, context } = await fixture(testContext);
  await id();
  const insert = database.prepare(`
    INSERT INTO pantry_requests (id, user_id, generation, client_id, reference_kind,
      reference_id, product_id, stock_unit_id, quantity_per_serving, quantity, state, created_at)
    VALUES (?, ?, ?, 'example-request', 'food', 1, 1, 4, 1, 1, 'uncertain', ?)
  `);
  const { generation } = connection(context);
  insert.run(randomUUID(), context.user_id, generation, context.now);
  const reset = () => json(admin, resetPath, { replaced: true });
  const refused = await reset();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "pantry_requests_unresolved");
  assert.deepEqual(states(), ["active"]);
  database.exec("UPDATE pantry_requests SET state = 'delivered'");
  assert.equal((await reset()).status, 200);
  assert.deepEqual(states(), ["superseded"]);
});

test("waiting-only and interrupted previews write zero rows", async (testContext) => {
  const { preview, rows, hold, post, amend } = await fixture(testContext);
  const waiting = await preview(input(1, "line-1"));
  assert.deepEqual([waiting.snapshot_id, waiting.snapshot_hash], [null, null]);
  assert.deepEqual(rows(), []);
  const paused = hold("/objects/products/1");
  const pending = post("/preview", input());
  try {
    await paused.reached;
    await amend();
  } finally {
    paused.release();
  }
  const write = await pending;
  assert.equal(write.status, 409);
  assert.equal(write.body.error.code, "grocery_order_changed");
  assert.deepEqual(rows(), []);
});

test("snapshot verification is server-only", () => {
  const name = "verify_order_snapshot";
  const isVerifier = (operation: { name: string }) => operation.name === name;
  assert.equal(isGroceryOperation(name), false);
  assert.equal(operations.some(isVerifier), false);
  for (const mode of ["access", "fallback"] as const) {
    const agent = agentOperationsFor(mode);
    assert.equal(agent.some(isVerifier), false);
    assert.ok(agent.every(({ name }) => name !== "preview_grocery_order"));
  }
});
