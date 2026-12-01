import assert from "node:assert/strict";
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
  const lines = [mapped(0), mapped(1), ...(allMapped ? [mapped(2)] : [])];
  assert.equal((await post("", { ...orderPayload, lines })).status, 200);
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
    database
      .prepare<[], Record<string, unknown>>(
        "SELECT * FROM grocery_order_previews ORDER BY id",
      )
      .all();
  const states = () => rows().map(({ state }) => state);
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
    post,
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
  const { admin, context, database, preview, rows, states, amend } =
    await fixture(testContext);
  const first = await preview();
  assert.ok(first.snapshot_id && first.snapshot_hash);
  assert.partialDeepStrictEqual(rows()[0], {
    ...connection(context),
    order_revision: 1,
    state: "active",
  });
  assert.deepEqual(await preview(), first);
  assert.equal(rows().length, 1);
  const duplicate = `INSERT INTO grocery_order_previews SELECT id + 1, order_id,
    order_revision, selected, snapshot_hash, plans, waiting, generation, restore_nonce,
    state, created_at FROM grocery_order_previews`;
  assert.throws(() => database.exec(duplicate), /UNIQUE constraint failed/);
  await preview(input(1, ["line-1", "line-0"]));
  assert.deepEqual(states(), ["superseded", "active"]);
  await amend();
  await preview(input(2));
  assert.deepEqual(states(), ["superseded", "superseded", "active"]);
  for (const { summary } of first.plans)
    assert.equal(groceryPlan.safeParse(summary).success, false);
  const beforeReset = rows();
  const reset = await json(admin, "/api/pantry/connection/reset", {
    replaced: true,
  });
  assert.equal(reset.status, 200);
  assert.deepEqual(
    rows(),
    beforeReset.map((row) => ({ ...row, state: "superseded" })),
  );
});

test("handoff verifies plan and owner and rejects changed stored content", async (testContext) => {
  const { context, database, approval, verify, member } =
    await fixture(testContext);
  const token = await approval();
  const {
    plans: [plan],
  } = await verify(token);
  assert.ok(plan);
  assert.equal(plan.plan_hash, sha256(canonical(plan.plan)));
  const missing = { code: "grocery_not_found" };
  await assert.rejects(verify({ ...token, id: token.id + 1 }), missing);
  const other = { ...context, user_id: member.user.id };
  const foreign = verifyOrderSnapshot(other, token.id, token.hash);
  await assert.rejects(foreign, missing);
  database.exec("UPDATE grocery_order_previews SET plans = '[]'");
  await assert.rejects(verify(token), stale);
});

test("handoff checks revision and connection, and rejects an id reused by another order", async (testContext) => {
  const { context, database, approval, verify, amend, post } =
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
  const order = { ...orderPayload, source_order_id, lines: [mapped(0)] };
  assert.equal((await post("", order)).status, 200);
  const replacement = await approval({ ...input(), source_order_id });
  assert.equal(replacement.id, token.id);
  assert.notEqual(replacement.hash, token.hash);
  await assert.rejects(verify(token), stale);
});

test("waiting-only preview retires prior approval without writing new rows", async (testContext) => {
  const { approval, verify, preview, setKey, states } =
    await fixture(testContext);
  assert.equal((await preview(input(1, ["line-1"]))).snapshot_id, null);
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

for (const mode of ["preview", "verify"] as const) {
  test(`conflicting product reads make ${mode} stale`, async (testContext) => {
    const { hold, request, approval, verify, routes, rows } = await fixture(
      testContext,
      true,
    );
    const selection = input(1, ["line-0", "line-1"]);
    const path = "/objects/products/:id";
    const product = routes[path] as { location_id: number };
    routes[path] = { ...product, location_id: 5 };
    routes["/objects/locations/5"] = {
      id: 5,
      name: "Example second pantry",
      active: 1,
    };
    const token = await approval(selection);
    const before = rows();
    routes[path] = product;
    const change = async (release: () => void) => {
      const version = hold("/system/info");
      release();
      await version.reached;
      const second = hold(productPath);
      version.release();
      await second.reached;
      routes[path] = { ...product, location_id: 5 };
      second.release();
    };
    if (mode === "verify") {
      await during(
        hold,
        productPath,
        () => assert.rejects(verify(token), stale),
        change,
      );
    } else {
      const response = await during(
        hold,
        productPath,
        () => request(selection),
        change,
      );
      assert.deepEqual(response, { status: 409, body: { error: stale } });
    }
    assert.deepEqual(rows(), before);
  });
}

test("replay refuses a barcode read missing from the recording", async (testContext) => {
  const { admin, post, hold, request, complete, grocery, userId, rows } =
    await fixture(testContext, true);
  const barcode = "12345670";
  const barcodeKey = { kind: "barcode" as const, code: barcode };
  grocery.saveMapping(userId, {
    ...(await complete()),
    key: barcodeKey,
    barcodeAmount: 2,
  });
  assert.equal(
    (
      await post("/amend", {
        ...identity,
        expected_revision: 1,
        lines: [{ ...mapped(0), barcode }],
      })
    ).status,
    200,
  );
  const setBarcode = (action: string) =>
    json(admin, `${mappings}/${action}`, { key: barcodeKey });
  assert.equal((await setBarcode("ignore")).status, 200);
  const result = await during(
    hold,
    productPath,
    () => request(input(2, ["line-0", "line-1"])),
    async () => assert.equal((await setBarcode("unignore")).status, 200),
  );
  assert.deepEqual(result, { status: 409, body: { error: stale } });
  assert.deepEqual(rows(), []);
});
