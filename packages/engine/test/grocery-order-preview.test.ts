import assert from "node:assert/strict";
import { canonical, sha256 } from "../src/grocery/flow.ts";
import { listOrderOutput } from "../src/grocery/order-preview.ts";
import { groceryPlan } from "../src/grocery/proposal.ts";
import { mcpSession } from "./auth-support.ts";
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
const setup = {
  food: {
    create: {
      name: "Example crisps",
      serving_size: 10,
      serving_unit: "g",
      kcal: 20,
      provenance: "label" as const,
      source: "Example label",
    },
  },
  unit: { id: 4 },
  product: { id: 1 },
  location: { id: 3 },
  quantity_per_serving: 1,
};
const target = (expected_revision: number) => ({
  ...identity,
  expected_revision,
  source_line_id: "line-0",
});
const key = {
  kind: "store",
  issuer: identity.issuer,
  productId: "sku-0",
} as const;

async function fixture(context: Parameters<typeof mappingHarness>[0]) {
  const harness = await mappingHarness(context, "access", enabled);
  const post = async (suffix: string, body: unknown = identity) => {
    const result = await json(harness.admin, root + suffix, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const record = (lines = [orderLine(0), orderLine(1)]) =>
    post("", { ...orderPayload, lines });
  const list = () => post("/read");
  const stage = (input = setup) =>
    post("/lines/setup", { ...target(1), input });
  const attach = async () => {
    const { setup_hash } = await stage();
    return post("/lines/attach", {
      ...target(2),
      setup_hash,
      stock_per_unit: "0.5",
      shelf_life_days: null,
    });
  };
  return { ...harness, post, record, list, stage, attach };
}

test("the browser order index lists recorded orders only for the pantry owner", async (context) => {
  const { admin, member, post, record } = await fixture(context);
  assert.deepEqual(await post("/list", {}), { orders: [] });
  await record();
  const { placed_at, delivered_at } = orderPayload;
  assert.deepEqual(await post("/list", {}), {
    orders: [{ ...identity, placed_at, delivered_at }],
  });
  assert.equal((await json(member, `${root}/list`, {})).status, 403);
  assert.equal(
    (await json(admin, `${root}/list`, { user_id: member.user.id })).status,
    400,
  );
});

test("list returns summaries and hashes through HTTP and Access MCP with a closed output", async (context) => {
  const harness = await fixture(context);
  const { record, list, stage, post, database, grocery, userId, routes } =
    harness;
  routes["/objects/locations/8"] = { id: 8, name: "Shelf", active: 1 };
  const stagedSetup = { ...setup, location: { id: 8 } };
  await record();
  const { setup_hash } = await stage(stagedSetup);
  assert.partialDeepStrictEqual((await list()).lines[0], {
    match: "staged",
    reason: "setup_needed",
    pending: true,
    setup_hash,
  });
  await post("/lines/attach", {
    ...target(2),
    setup_hash,
    stock_per_unit: "0.5",
    shelf_life_days: null,
  });
  const before = database.prepare("SELECT total_changes() AS changes").get();
  const body = await list();
  assert.deepEqual(
    database.prepare("SELECT total_changes() AS changes").get(),
    before,
  );
  const proposal = await grocery.proposeLinked(userId, {
    ...stagedSetup,
    barcode: null,
    amount: 0.5000005,
    purchased_date: "2026-11-30",
    best_before_date: "never",
  });
  assert.ok(proposal.plan);
  assert.partialDeepStrictEqual(body, {
    revision: 3,
    lines: [
      {
        match: "attached",
        name: orderLine(0).name,
        revision: 3,
        reason: null,
        summary: { amount: 0.5000005, location: { id: 8 } },
        plan_hash: sha256(canonical(proposal.plan)),
      },
      { match: "unmapped", revision: 1, reason: "setup_needed" },
    ],
  });
  const client = await mcpSession(context, harness, userId);
  const result = await client.callTool({
    name: "list_grocery_order",
    arguments: identity,
  });
  assert.deepEqual(result.structuredContent, body);
  const inspect = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    assert.equal(groceryPlan.safeParse(value).success, false);
    for (const [field, child] of Object.entries(value)) {
      assert.ok(
        ![
          "overlaps",
          "restore_nonce",
          "generation",
          "food_seen",
          "binding_seen",
        ].includes(field),
        field,
      );
      inspect(child);
    }
  };
  inspect(body);
  assert.equal(
    listOrderOutput.safeParse({ ...body, generation: 1 }).success,
    false,
  );
  const [first] = body.lines;
  assert.equal(
    listOrderOutput.safeParse({
      ...body,
      lines: [{ ...first, summary: { ...first.summary, generation: 1 } }],
    }).success,
    false,
  );
});

test("attachments recheck revisions, connection, setup identity and scan on every list", async (context) => {
  const { record, attach, post, list, database } = await fixture(context);
  await record();
  await attach();
  await post("/amend", {
    ...target(3),
    source_line_id: undefined,
    lines: [orderLine(1, "2")],
  });
  const read = async () => (await list()).lines[0];
  assert.equal((await read()).match, "attached");
  database.pragma("foreign_keys = OFF");
  try {
    for (const [table, field] of [
      ["grocery_line_attachments", "generation"],
      ["grocery_line_attachments", "restore_nonce"],
      ["grocery_line_attachments", "setup_id"],
      ["grocery_line_attachments", "setup_hash"],
      ["grocery_staged_setups", "generation"],
      ["grocery_staged_setups", "restore_nonce"],
    ]) {
      const { value } = database
        .prepare(`SELECT ${field} AS value FROM ${table}`)
        .get() as { value: number | string };
      const update = database.prepare(`UPDATE ${table} SET ${field} = ?`);
      update.run(
        typeof value === "number" ? value + 1 : "f".repeat(value.length),
      );
      assert.equal((await read()).reason, "setup_stale", `${table}.${field}`);
      update.run(value);
    }
  } finally {
    database.pragma("foreign_keys = ON");
  }
  await post("/lines/scan", { ...target(4), code: "12345670" });
  assert.equal((await read()).reason, "setup_stale");
  const { setup_hash } = await post("/lines/setup", {
    ...target(5),
    input: setup,
  });
  await post("/lines/attach", {
    ...target(6),
    setup_hash,
    stock_per_unit: "1",
    shelf_life_days: null,
  });
  await post("/amend", {
    ...identity,
    expected_revision: 7,
    lines: [orderLine(0, "2")],
  });
  assert.equal((await read()).reason, "setup_stale");
  await post("/lines/ignore", target(8));
  assert.equal((await read()).reason, "line_locked");
});

test("live mapping and ignore supersede attachments and live product facts control readiness", async (context) => {
  const { record, attach, list, grocery, userId, complete, routes, hold } =
    await fixture(context);
  await record([{ ...orderLine(0), pack_text: "one tin" }, orderLine(1)]);
  await attach();
  const read = async () => (await list()).lines[0];
  const product = routes["/objects/products/:id"] as object;
  routes["/objects/products/:id"] = { ...product, location_id: 8 };
  assert.partialDeepStrictEqual(await read(), {
    match: "attached",
    reason: null,
    summary: { location: { id: 3 } },
  });
  routes["/objects/products/:id"] = { ...product, active: 0 };
  assert.equal((await read()).reason, "product_inactive");
  routes["/objects/products/:id"] = product;
  grocery.ignoreKey(userId, key);
  assert.equal((await read()).reason, "line_ignored");
  grocery.unignoreKey(userId, key);
  const saved = await complete();
  const paused = hold("/objects/products/1");
  const reading = read();
  try {
    await paused.reached;
    grocery.saveMapping(userId, { ...saved, key, packText: "one tin" });
  } finally {
    paused.release();
  }
  assert.equal((await reading).reason, "stale");
  const mapped = await read();
  assert.partialDeepStrictEqual(mapped, {
    match: "mapped",
    summary: { amount: 2.000002, location: { id: 3 } },
  });
  routes["/objects/locations/8"] = { id: 8, name: "Shelf", active: 1 };
  routes["/objects/products/:id"] = { ...product, location_id: 8 };
  const moved = await read();
  assert.deepEqual(moved.summary.location, { id: 8 });
  assert.notEqual(moved.plan_hash, mapped.plan_hash);
  let reads = 0;
  routes["/objects/products/:id"] = () => ({
    ...product,
    location_id: ++reads === 1 ? 3 : 8,
  });
  assert.equal((await read()).reason, "product_changed");
  routes["/objects/products/:id"] = { ...product, qu_id_stock: 5 };
  assert.equal((await read()).reason, "unit_mismatch");
  routes["/objects/products/:id"] = new Response(null, { status: 500 });
  assert.equal((await read()).reason, "grocy_unavailable");
});

for (const change of ["amend", "reset"] as const) {
  test(`list refuses a concurrent ${change} during the Grocy read`, async (context) => {
    const { record, attach, list, hold, post, admin } = await fixture(context);
    await record();
    await attach();
    const paused = hold("/objects/products/1");
    const pending = list();
    const refused = assert.rejects(
      pending,
      new RegExp(
        change === "reset"
          ? "grocery_connection_changed"
          : "grocery_order_changed",
      ),
    );
    try {
      await paused.reached;
      if (change === "reset")
        assert.equal(
          (
            await json(admin, "/api/pantry/connection/reset", {
              replaced: true,
            })
          ).status,
          200,
        );
      else
        await post("/amend", {
          ...identity,
          expected_revision: 3,
          lines: [orderLine(1, "2")],
        });
    } finally {
      paused.release();
    }
    await refused;
  });
}
