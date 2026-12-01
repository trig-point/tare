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

async function fixture(
  testContext: Parameters<typeof mappingHarness>[0],
  allMapped = false,
) {
  const harness = await mappingHarness(testContext, "access", enabled);
  const { admin, database, grocery, userId, complete } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const lines = Array.from({ length: allMapped ? 3 : 2 }, (_, index) => ({
    ...orderLine(index, "1"),
    pack_text: "two tins",
  }));
  assert.equal((await post("", { ...orderPayload, lines })).status, 200);
  const completed = await complete();
  const mapping = (productId: string) => ({
    ...completed,
    key: { kind: "store" as const, issuer: identity.issuer, productId },
  });
  for (const line of allMapped ? lines : lines.slice(0, 1))
    grocery.saveMapping(userId, mapping(line.issuer_product_id));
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
  const approval = async () => {
    const { snapshot_id, snapshot_hash } = await preview();
    assert.ok(snapshot_id && snapshot_hash);
    return { snapshotId: snapshot_id, hash: snapshot_hash };
  };
  const setKey = async (action: "ignore" | "unignore", productId = "sku-0") => {
    const response = await json(
      admin,
      `/api/pantry/groceries/mappings/${action}`,
      {
        key: { kind: "store", issuer: identity.issuer, productId },
      },
    );
    assert.equal(response.status, 200);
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
  return {
    ...harness,
    context,
    preview,
    post,
    approval,
    rows,
    states,
    amend,
    setKey,
  };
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
  const { context, database, approval, states, member } =
    await fixture(testContext);
  const { snapshotId, hash } = await approval();
  const verified = await verifyOrderSnapshot(context, snapshotId, hash);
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
  const verify = (id = snapshotId) => verifyOrderSnapshot(context, id, hash);
  const other = { ...context, user_id: member.user.id };
  const missing = { code: "grocery_not_found" };
  await assert.rejects(verify(snapshotId + 1), missing);
  await assert.rejects(verifyOrderSnapshot(other, snapshotId, hash), missing);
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
  assert.notEqual((await approval()).snapshotId, snapshotId);
  assert.deepEqual(states(), ["superseded", "active"]);
});

test("verified handoff refuses stale revisions, restores and retired rows independently", async (testContext) => {
  const { context, database, approval, amend } = await fixture(testContext);
  const { snapshotId, hash } = await approval();
  const verify = () => verifyOrderSnapshot(context, snapshotId, hash);
  await amend();
  await assert.rejects(verify(), { code: "grocery_order_changed" });
  database.exec("UPDATE grocery_restore_nonce SET nonce = 'next-restore'");
  await assert.rejects(verify(), { code: "grocery_connection_changed" });
  database.exec("UPDATE grocery_order_previews SET state = 'superseded'");
  await assert.rejects(verify(), { code: "grocery_snapshot_stale" });
});

test("refused reset preserves snapshots and successful reset retires them", async (testContext) => {
  const { admin, approval, states, database, context } =
    await fixture(testContext);
  await approval();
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

for (const mode of ["preview", "verify"] as const) {
  test(`food edit during held ${mode} cannot approve old nutrition`, async (testContext) => {
    const { context, admin, hold, post, approval, database } =
      await fixture(testContext);
    const { snapshotId, hash } = await approval();
    const food = database
      .prepare("SELECT food_id FROM grocery_mappings")
      .pluck()
      .get();
    const paused = hold("/objects/quantity_units/4");
    const pending =
      mode === "preview"
        ? post("/preview", input())
        : assert.rejects(
            verifyOrderSnapshot(context, snapshotId, hash),
            /grocery_snapshot_stale/,
          );
    let newer: Awaited<ReturnType<typeof approval>> | undefined;
    try {
      await paused.reached;
      assert.equal(
        (await json(admin, `/api/foods/${food}`, { kcal: 125 }, "PATCH"))
          .status,
        200,
      );
      if (mode === "preview") newer = await approval();
    } finally {
      paused.release();
    }
    if (newer) {
      assert.partialDeepStrictEqual(await pending, {
        status: 200,
        body: {
          snapshot_id: newer.snapshotId,
          snapshot_hash: newer.hash,
        },
      });
      await verifyOrderSnapshot(context, newer.snapshotId, newer.hash);
    } else await pending;
  });
}

test("ignore then unignore during held reads cannot leak line_ignored", async (testContext) => {
  const { context, hold, post, preview, setKey } = await fixture(
    testContext,
    true,
  );
  const selection = input(1, "line-0", "line-1", "line-2");
  const original = await preview(selection);
  assert.ok(original.snapshot_id && original.snapshot_hash);
  const product = "/objects/products/1";
  const first = hold(product);
  const pending = post("/preview", selection);
  try {
    await first.reached;
    await setKey("ignore", "sku-1");
    const second = hold(product);
    first.release();
    await second.reached;
    const third = hold(product);
    second.release();
    try {
      await third.reached;
      await setKey("unignore", "sku-1");
    } finally {
      third.release();
    }
  } finally {
    first.release();
  }
  const response = await pending;
  if (response.status === 409) {
    assert.equal(response.body.error.code, "grocery_snapshot_stale");
  } else {
    assert.deepEqual(response, { status: 200, body: original });
  }
  await verifyOrderSnapshot(
    context,
    original.snapshot_id,
    original.snapshot_hash,
  );
});

test("an approval hash rejects a reused snapshot id", async (testContext) => {
  const { context, database, approval, preview, post } =
    await fixture(testContext);
  const { snapshotId, hash } = await approval();
  database.exec("DELETE FROM grocery_order_previews");
  const source_order_id = "other-example-order";
  const lines = [{ ...orderLine(0, "1"), pack_text: "two tins" }];
  assert.equal(
    (await post("", { ...orderPayload, source_order_id, lines })).status,
    200,
  );
  const replacement = await preview({ ...input(), source_order_id });
  assert.equal(replacement.snapshot_id, snapshotId);
  assert.notEqual(replacement.snapshot_hash, hash);
  await assert.rejects(verifyOrderSnapshot(context, snapshotId, hash), {
    code: "grocery_snapshot_stale",
  });
});

test("waiting-only preview retires approval even if the key is restored", async (testContext) => {
  const { context, approval, preview, setKey, states } =
    await fixture(testContext);
  const { snapshotId, hash } = await approval();
  await setKey("ignore");
  const waiting = await preview();
  assert.deepEqual([waiting.snapshot_id, waiting.snapshot_hash], [null, null]);
  assert.deepEqual(states(), ["superseded"]);
  await setKey("unignore");
  await assert.rejects(verifyOrderSnapshot(context, snapshotId, hash), {
    code: "grocery_snapshot_stale",
  });
});

test("snapshot verification stays outside the browser and public registry", () => {
  const registered = operations.filter(
    ({ callerClass }) => callerClass !== "browser_and_agent",
  );
  assert.deepEqual(registered.map(({ name }) => name).sort(), [
    "add_user",
    "attach_grocery_setup",
    "cancel_grocery_batch",
    "close_grocery_batch",
    "connect_oura",
    "create_agent_token",
    "create_inbound_token",
    "delete_agent_token",
    "detach_grocery_setup",
    "discard_grocery_batch",
    "dismiss_target_notice",
    "draft_grocery_batch",
    "edit_grocery_line_food_kcal",
    "ignore_grocery_key",
    "ignore_grocery_order_line",
    "list_agent_tokens",
    "list_pantry_products",
    "open_sign_in",
    "pick_grocery_line",
    "preview_grocery_order",
    "read_body_units",
    "read_calendar_settings",
    "read_grocery_batch",
    "read_oura_connection",
    "read_pantry_link",
    "remove_grocery_line",
    "rename_grocery_line",
    "rotate_inbound_token",
    "save_body_units",
    "save_calendar_settings",
    "save_day_settings",
    "save_grocery_mapping",
    "scan_grocery_line",
    "scan_grocery_order_line",
    "search_foods",
    "search_grocery_line",
    "session_check",
    "sign_in",
    "sign_off_day",
    "sign_out",
    "unignore_grocery_key",
    "unignore_grocery_order_line",
    "update_profile",
  ]);
  assert.ok(isGroceryOperation("preview_grocery_order"));
  for (const mode of ["access", "fallback"] as const)
    assert.ok(
      agentOperationsFor(mode).every(
        ({ name }) => name !== "preview_grocery_order",
      ),
    );
});
