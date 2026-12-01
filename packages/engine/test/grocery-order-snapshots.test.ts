import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { canonical, groceryPlan, sha256 } from "../src/grocery/flow.ts";
import { previewOrderOutput } from "../src/grocery/order-preview.ts";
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

const root = "/api/pantry/groceries/orders";
const mappings = "/api/pantry/groceries/mappings";
const productPath = "/objects/products/1";
const stale = { code: "grocery_snapshot_stale" };
const input = (expected_revision = 1, line_ids = ["line-0"]) => ({
  ...identity,
  expected_revision,
  line_ids,
});
const key = (productId = "sku-0") => ({
  kind: "store" as const,
  issuer: identity.issuer,
  productId,
});
const mapped = (index: number) => ({
  ...orderLine(index, "1"),
  pack_text: "two tins",
});

async function fixture(
  testContext: Parameters<typeof mappingHarness>[0],
  allMapped = false,
) {
  const harness = await mappingHarness(testContext, "access", enabled);
  const { admin, database, grocery, userId, complete } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const record = (
    lines: ReturnType<typeof mapped>[],
    source_order_id = identity.source_order_id,
  ) => post("", { ...orderPayload, source_order_id, lines });
  const lines = [mapped(0), mapped(1), ...(allMapped ? [mapped(2)] : [])];
  assert.equal((await record(lines)).status, 200);
  const mapping = await complete();
  for (const line of allMapped ? lines : lines.slice(0, 1))
    grocery.saveMapping(userId, {
      ...mapping,
      key: key(line.issuer_product_id),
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
  const request = (selection = input()) => post("/preview", selection);
  const preview = async (selection = input()) => {
    const result = await request(selection);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return previewOrderOutput.parse(result.body);
  };
  const approval = async (selection = input()) => {
    const { snapshot_id, snapshot_hash } = await preview(selection);
    assert.ok(snapshot_id && snapshot_hash);
    return { id: snapshot_id, hash: snapshot_hash };
  };
  const verify = ({ id, hash }: Awaited<ReturnType<typeof approval>>) =>
    verifyOrderSnapshot(context, id, hash);
  const rows = () =>
    database.prepare("SELECT * FROM grocery_order_previews ORDER BY id").all();
  const states = () => rows().map((row) => (row as { state: string }).state);
  const amendment = {
    ...identity,
    expected_revision: 1,
    lines: [orderLine(1, "3")],
  };
  const amend = async () =>
    assert.equal((await post("/amend", amendment)).status, 200);
  const setKey = async (action: "ignore" | "unignore", sku?: string) => {
    const reply = await json(admin, `${mappings}/${action}`, { key: key(sku) });
    assert.equal(reply.status, 200);
  };
  return {
    ...harness,
    context,
    record,
    request,
    preview,
    approval,
    verify,
    rows,
    states,
    amend,
    setKey,
  };
}

async function during<Outcome>(
  hold: Awaited<ReturnType<typeof mappingHarness>>["hold"],
  path: string,
  read: () => Promise<Outcome>,
  change: (release: () => void) => Promise<unknown>,
) {
  const paused = hold(path);
  const pending = read();
  try {
    await paused.reached;
    await change(paused.release);
  } finally {
    paused.release();
  }
  return pending;
}

test("snapshots persist, replay and supersede under a unique active index", async (testContext) => {
  const { context, database, preview, rows, states, amend } =
    await fixture(testContext);
  const first = await preview();
  assert.ok(first.snapshot_id && first.snapshot_hash);
  assert.partialDeepStrictEqual(rows()[0], {
    ...connection(context),
    id: first.snapshot_id,
    order_revision: 1,
    snapshot_hash: first.snapshot_hash,
    selected: '["line-0"]',
    state: "active",
    created_at: context.now,
  });
  assert.deepEqual(await preview(), first);
  assert.equal(rows().length, 1);
  const duplicate = `INSERT INTO grocery_order_previews SELECT id + 1, order_id,
    order_revision, selected, snapshot_hash, plans, waiting, generation, restore_nonce,
    state, created_at FROM grocery_order_previews`;
  assert.throws(() => database.exec(duplicate), /UNIQUE constraint failed/);
  const next = await preview(input(1, ["line-1", "line-0"]));
  assert.notEqual(next.snapshot_id, first.snapshot_id);
  await amend();
  assert.ok((await preview(input(2))).snapshot_id);
  assert.deepEqual(states(), ["superseded", "superseded", "active"]);
  for (const { summary } of first.plans)
    assert.equal(groceryPlan.safeParse(summary).success, false);
});

test("handoff verifies plan, owner, stored content and fresh evidence", async (testContext) => {
  const { context, database, approval, verify, member } =
    await fixture(testContext);
  const token = await approval();
  const { plans } = await verify(token);
  const [plan] = plans;
  assert.ok(plan);
  assert.equal(plan.plan_hash, sha256(canonical(plan.plan)));
  const missing = { code: "grocery_not_found" };
  await assert.rejects(verify({ ...token, id: token.id + 1 }), missing);
  const other = { ...context, user_id: member.user.id };
  await assert.rejects(
    verifyOrderSnapshot(other, token.id, token.hash),
    missing,
  );
  const record = database.prepare(
    "UPDATE grocery_order_previews SET plans = ?",
  );
  record.run(JSON.stringify([{ ...plan, plan: "{" }]));
  await assert.rejects(verify(token), stale);
  record.run(JSON.stringify([{ ...plan, plan: canonical(plan.plan) }]));
  database.exec("UPDATE grocery_order_lines SET revision = revision + 1");
  await assert.rejects(verify(token), stale);
});

test("handoff checks revision and connection, and rejects an id reused by another order", async (testContext) => {
  const { context, database, approval, verify, amend, record } =
    await fixture(testContext);
  const token = await approval();
  await amend();
  await assert.rejects(verify(token), { code: "grocery_order_changed" });
  const { restore_nonce } = connection(context);
  const restore = database.prepare(
    "UPDATE grocery_restore_nonce SET nonce = ?",
  );
  restore.run("next-restore");
  await assert.rejects(verify(token), { code: "grocery_connection_changed" });
  restore.run(restore_nonce);
  database.exec("DELETE FROM grocery_order_previews");
  const source_order_id = "other-example-order";
  assert.equal((await record([mapped(0)], source_order_id)).status, 200);
  const replacement = await approval({ ...input(), source_order_id });
  assert.equal(replacement.id, token.id);
  assert.notEqual(replacement.hash, token.hash);
  await assert.rejects(verify(token), stale);
});

test("refused reset preserves the snapshot and successful reset retires it", async (testContext) => {
  const { admin, approval, states, database, context } =
    await fixture(testContext);
  await approval();
  const insert = database.prepare(`
    INSERT INTO pantry_requests (id, user_id, generation, client_id, reference_kind,
      reference_id, product_id, stock_unit_id, quantity_per_serving, quantity, state, created_at)
    VALUES (?, ?, ?, 'example-request', 'food', 1, 1, 4, 1, 1, 'uncertain', ?)
  `);
  insert.run(
    randomUUID(),
    context.user_id,
    connection(context).generation,
    context.now,
  );
  const reset = () =>
    json(admin, "/api/pantry/connection/reset", { replaced: true });
  const refused = await reset();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "pantry_requests_unresolved");
  assert.deepEqual(states(), ["active"]);
  database.exec("UPDATE pantry_requests SET state = 'delivered'");
  assert.equal((await reset()).status, 200);
  assert.deepEqual(states(), ["superseded"]);
});

test("waiting-only preview retires prior approval without writing new rows", async (testContext) => {
  const { approval, verify, preview, setKey, states } =
    await fixture(testContext);
  const waiting = () => preview(input(1, ["line-1"]));
  assert.equal((await waiting()).snapshot_id, null);
  assert.deepEqual(states(), []);
  const token = await approval();
  await setKey("ignore");
  const retired = await preview();
  assert.deepEqual([retired.snapshot_id, retired.snapshot_hash], [null, null]);
  assert.deepEqual(states(), ["superseded"]);
  await setKey("unignore");
  await assert.rejects(verify(token), stale);
});

test("amendment during a held read refuses the preview before inserting", async (testContext) => {
  const { request, hold, amend, states } = await fixture(testContext);
  const result = await during(hold, productPath, request, amend);
  assert.deepEqual(result, {
    status: 409,
    body: { error: { code: "grocery_order_changed" } },
  });
  assert.deepEqual(states(), []);
});

for (const change of ["food", "mapping"] as const) {
  for (const mode of ["preview", "verify"] as const) {
    test(`${change} edit during held ${mode} cannot approve old evidence`, async (testContext) => {
      const {
        admin,
        hold,
        request,
        approval,
        verify,
        database,
        complete,
        states,
      } = await fixture(testContext);
      const token = await approval();
      const food = database
        .prepare("SELECT food_id FROM grocery_mappings")
        .pluck()
        .get();
      const mapping = change === "mapping" ? await complete() : undefined;
      const update = async () => {
        const reply = mapping
          ? await json(admin, mappings, { ...mapping, key: key() })
          : await json(admin, `/api/foods/${food}`, { kcal: 125 }, "PATCH");
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
      };
      const unit = "/objects/quantity_units/4";
      if (mode === "verify") {
        await during(
          hold,
          unit,
          () => assert.rejects(verify(token), stale),
          update,
        );
      } else {
        let newer = token;
        const result = await during(hold, unit, request, async () => {
          await update();
          newer = await approval();
        });
        assert.notEqual(newer.hash, token.hash);
        assert.equal(result.status, 200);
        assert.equal(result.body.snapshot_id, newer.id);
        await verify(newer);
        assert.deepEqual(states(), ["superseded", "active"]);
      }
    });
  }
}

test("ignore then unignore during held reads cannot leak line_ignored", async (testContext) => {
  const { hold, request, preview, setKey } = await fixture(testContext, true);
  const selection = input(1, ["line-0", "line-1", "line-2"]);
  const original = await preview(selection);
  const result = await during(
    hold,
    productPath,
    () => request(selection),
    async (release) => {
      await setKey("ignore", "sku-1");
      const second = hold(productPath);
      release();
      await second.reached;
      const third = hold(productPath);
      second.release();
      try {
        await third.reached;
        await setKey("unignore", "sku-1");
      } finally {
        third.release();
      }
    },
  );
  assert.deepEqual(result, { status: 200, body: original });
});

test("verifyOrderSnapshot has no registered handler or exposure", () => {
  const name = verifyOrderSnapshot.name;
  const registryName = name.replace(
    /[A-Z]/g,
    (letter) => `_${letter.toLowerCase()}`,
  );
  assert.equal(isGroceryOperation(registryName), false);
  for (const operation of operations) {
    assert.notEqual(operation.name, registryName);
    assert.doesNotMatch(
      operation.handler.toString(),
      new RegExp(`\\b${name}\\b`),
    );
  }
  for (const mode of ["access", "fallback"] as const)
    assert.ok(
      agentOperationsFor(mode).every(({ name }) => name !== registryName),
    );
});
