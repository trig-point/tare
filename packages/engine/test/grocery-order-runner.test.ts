import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openRequestOverlaps } from "../src/grocery/flow.ts";
import { releaseFrozenPlan } from "../src/grocery/order-runner.ts";
import { newRunnerId } from "../src/grocery/reserved-ids.ts";
import { claimGroceryStep, readGrocery } from "../src/grocery/store.ts";
import { mappingHarness, storeKey } from "./support/grocery-mappings.ts";
import {
  enabled,
  identity,
  orderLine,
  orderPayload,
} from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";

const now = "2026-01-01T00:00:00.000Z";
const clock = { now: () => new Date(now) };
const root = "/api/pantry/groceries/orders";
const add = "/stock/products/1/add";
const max = "/objects/stock_log";

async function fixture(context: TestContext, independent = false) {
  const harness = await mappingHarness(context, "access", enabled, true);
  const { admin, database, grocery, routes, userId } = harness;
  const post = (path: string, body: unknown) => json(admin, root + path, body);
  const line_ids = independent ? ["line-0", "line-1"] : ["line-0"];
  await post("", {
    ...orderPayload,
    lines: line_ids.map((_id, index) => ({
      ...orderLine(index, "1"),
      pack_text: "two tins",
    })),
  });
  let receipt = 92;
  for (const [index] of line_ids.entries()) {
    const productId = index + 1;
    const product = routes["/objects/products/:id"] as object;
    routes[`/objects/products/${productId}`] = { ...product, id: productId };
    if (index) {
      routes["/stock/products/2/add"] = ({ body }: { body: object }) => [
        {
          ...body,
          id: ++receipt,
          product_id: 2,
          transaction_id: String(receipt),
          undone: 0,
        },
      ];
    }
    grocery.saveMapping(userId, {
      ...(await harness.complete(null, productId)),
      key: { ...storeKey, issuer: identity.issuer, productId: `sku-${index}` },
    });
  }
  const approve = async () => {
    const input = { ...identity, expected_revision: 1, line_ids };
    const { status, body } = await post("/preview", input);
    assert.equal(status, 200);
    return {
      ...input,
      snapshot_id: body.snapshot_id,
      snapshot_hash: body.snapshot_hash,
    };
  };
  const input = await approve();
  const confirm = (approval = input) => post("/confirm", approval);
  const ids = () =>
    database
      .prepare("SELECT runner_id FROM grocery_freeze_plans ORDER BY number")
      .pluck()
      .all() as string[];
  const states = () =>
    database
      .prepare("SELECT state || revision FROM grocery_order_lines ORDER BY id")
      .pluck()
      .all();
  const run = () => grocery.runFrozen(userId);
  const count = (path = add) =>
    harness.calls.filter((call) => call === path).length;
  const request = (index = 0) =>
    readGrocery(database, userId, ids()[index] ?? "");
  return { ...harness, approve, confirm, ids, states, run, count, request };
}

test("runner records line settlement with the purchase and binds once", async (context) => {
  const {
    database,
    confirm,
    run,
    states,
    request,
    count,
    hold,
    ids,
    grocery,
    userId,
  } = await fixture(context);
  const paused = hold(max);
  database.exec(
    "CREATE TEMP TRIGGER block_binding BEFORE UPDATE ON pantry_bindings BEGIN SELECT RAISE(IGNORE); END",
  );
  assert.equal((await confirm()).status, 200);
  await paused.reached;
  const pass = run();
  assert.equal(run(), pass);
  assert.equal(count(), 1);
  paused.release();
  await pass;
  assert.deepEqual(states(), ["binding_pending2"]);
  assert.equal(request()?.request.state, "binding_pending");
  const id = ids()[0] ?? "";
  assert.equal(releaseFrozenPlan(database, id, now), false);
  assert.deepEqual(states(), ["binding_pending2"]);
  database.exec("DROP TRIGGER block_binding");
  const plan = JSON.parse(request()?.request.plan ?? "null");
  await grocery.executeReserved(userId, { mutation_id: id, plan });
  await run();
  assert.deepEqual(states(), ["stocked2"]);
  assert.equal(request()?.request.state, "completed");
  assert.equal(count(), 2);
});

test("an uncertain add holds its lines and independent plans continue", async (context) => {
  const { routes, run, confirm, states, request, count, database, ids } =
    await fixture(context, true);
  routes[add] = () => {
    throw new Error("Response lost");
  };
  await run();
  assert.equal((await confirm()).status, 200);
  await run();
  assert.equal(request()?.steps[0]?.state, "uncertain");
  assert.equal(request(1)?.request.state, "completed");
  assert.deepEqual(states(), ["needs_attention2", "stocked2"]);
  database.exec(
    "UPDATE grocery_steps SET stock_log_max = NULL WHERE state = 'uncertain'",
  );
  const before = request();
  assert.equal(releaseFrozenPlan(database, ids()[0] ?? "", now), false);
  assert.deepEqual(request(), before);
  await run();
  assert.deepEqual([count(), count("/stock/products/2/add")], [2, 2]);
});

test("last read catches location drift", async (context) => {
  const { confirm, run, states, request, count, hold, routes, database } =
    await fixture(context);
  const paused = hold(max);
  assert.equal((await confirm()).status, 200);
  await paused.reached;
  assert.equal(releaseFrozenPlan(database, newRunnerId(), now), false);
  const product = routes["/objects/products/1"] as object;
  routes["/objects/products/1"] = { ...product, location_id: 9 };
  paused.release();
  await run();
  assert.equal(count(), 1);
  assert.equal(request()?.request.state, "abandoned");
  assert.deepEqual(
    request()?.steps.map(({ state, stock_log_max }) => [state, stock_log_max]),
    [["pending", null]],
  );
  assert.deepEqual(states(), ["open3"]);
});

test("an in-flight claim blocks release and a rejected claim cannot be taken again", async (context) => {
  const { client, confirm, run, ids, database, request, count, states } =
    await fixture(context);
  const sending = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  context.mock.method(client, "addStock", async () => {
    sending.resolve();
    await resume.promise;
    return { status: "not_sent", reason: "transport" };
  });
  assert.equal((await confirm()).status, 200);
  await sending.promise;
  const before = request();
  assert.ok(before);
  assert.equal(before.steps[0]?.state, "sending");
  assert.equal(releaseFrozenPlan(database, ids()[0] ?? "", now), false);
  assert.deepEqual(request(), before);
  resume.resolve();
  await run();
  assert.equal(request()?.steps[0]?.state, "rejected");
  assert.deepEqual(states(), ["needs_attention2"]);
  assert.equal(
    claimGroceryStep(
      database,
      { request_id: before.request.id, number: 1 },
      clock,
      { product_id: 1, stock_log_max: 0 },
    ),
    null,
  );
  assert.equal(count(), 1);
});

test("release before the insert invalidates the runner's approval", async (context) => {
  const {
    confirm,
    hold,
    run,
    states,
    database,
    ids,
    count,
    request,
    grocery,
    approve,
  } = await fixture(context);
  const pending = Promise.withResolvers<void>();
  const gate = context.mock.method(grocery, "runFrozen", () => pending.promise);
  assert.equal((await confirm()).status, 200);
  gate.mock.restore();
  pending.resolve();
  const reproposal = hold("/objects/products/1");
  const pass = run();
  await reproposal.reached;
  assert.equal(releaseFrozenPlan(database, ids()[0] ?? "", now), true);
  reproposal.release();
  await pass;
  assert.deepEqual(states(), ["open3"]);
  assert.equal(request(), null);
  assert.equal(count(), 1);
  assert.equal((await confirm(await approve())).status, 200);
  await run();
  assert.deepEqual(states(), ["stocked4"]);
});

test("confirmation enforces the combined cap and the runner uses its reserved slot", async (context) => {
  const { confirm, database, grocery, run, request, count } =
    await fixture(context);
  const paused = Promise.withResolvers<void>();
  const gate = context.mock.method(grocery, "runFrozen", () => paused.promise);
  const clone = database.prepare(`INSERT INTO grocery_requests
    SELECT NULL, user_id, ?, plan_hash, json_set(plan, '$.product.id', 2, '$.food', json_object('food_id', 999999)), generation, url, username,
      restore_nonce, food_id, food_fingerprint, 'open', created_at, updated_at FROM grocery_requests WHERE id = 1`);
  for (let index = 0; index < 99; index++) clone.run(randomUUID());
  const extra = randomUUID();
  clone.run(extra);
  const refused = await confirm();
  assert.equal(refused.body.error?.code, "grocery_overlaps_unbounded");
  assert.equal(
    database.prepare("SELECT count(*) FROM grocery_freezes").pluck().get(),
    0,
  );
  database
    .prepare(
      "UPDATE grocery_requests SET state = 'abandoned' WHERE mutation_id = ?",
    )
    .run(extra);
  assert.equal((await confirm()).status, 200);
  clone.run(randomUUID());
  assert.throws(() => openRequestOverlaps(database, new Set(), null), {
    code: "grocery_overlaps_unbounded",
  });
  gate.mock.restore();
  paused.resolve();
  await run();
  assert.equal(request()?.request.state, "completed");
  assert.equal(count(), 2);
});

test("a standalone grocery wakes the waiting runner on success and error", async (context) => {
  for (const fail of [false, true]) {
    const {
      client,
      grocery,
      database,
      routes,
      userId,
      confirm,
      run,
      calls,
      request,
    } = await fixture(context);
    const product = routes["/objects/products/1"] as object;
    routes["/objects/products/2"] = { ...product, id: 2 };
    routes["/stock/products/2/add"] = ({ body }: { body: object }) => [
      { ...body, id: 95, product_id: 2, transaction_id: "95", undone: 0 },
    ];
    const intent = JSON.parse(
      String(
        database.prepare("SELECT plan FROM grocery_requests").pluck().get(),
      ),
    );
    const { plan } = await grocery.propose(userId, {
      ...intent,
      product: { id: 2 },
    });
    assert.ok(plan);
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const productRead = client.product;
    context.mock.method(
      client,
      "product",
      async (...args: Parameters<typeof productRead>) => {
        if (args[1] === 2) {
          reached.resolve();
          await release.promise;
          if (fail)
            return { status: "failed" as const, reason: "transport" as const };
        }
        return productRead(...args);
      },
    );
    const execution = grocery.execute(userId, {
      mutation_id: randomUUID(),
      plan,
    });
    await reached.promise;
    assert.equal((await confirm()).status, 200);
    const before = calls.length;
    const pass = run();
    await Promise.resolve();
    assert.equal(calls.length, before);
    release.resolve();
    if (fail) await assert.rejects(execution, { code: "pantry_read_failed" });
    else assert.equal((await execution).request?.state, "completed");
    await pass;
    assert.equal(request()?.request.state, "completed");
  }
});
