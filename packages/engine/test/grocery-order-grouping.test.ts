import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { exactGroupedReceipt } from "../src/grocery/order-amounts.ts";
import { previewOrderOutput } from "../src/grocery/order-preview.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { mappingHarness } from "./support/grocery-mappings.ts";
import {
  enabled,
  identity,
  orderLine,
  orderPayload,
} from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const root = "/api/pantry/groceries/orders";
const selection = (expected_revision: number, ...indices: number[]) => ({
  ...identity,
  expected_revision,
  line_ids: indices.map((index) => `line-${index}`),
});
const descriptors = {
  food: {
    create: {
      name: "Example soup",
      serving_size: 10,
      serving_unit: "g",
      kcal: 20,
      provenance: "label",
      source: "Example label",
    },
  },
  unit: { id: 4 },
  product: { id: 1 },
  location: { id: 3 },
  quantity_per_serving: 1,
};

async function fixture(context: Parameters<typeof mappingHarness>[0]) {
  const harness = await mappingHarness(context, "access", enabled, true);
  const post = async (suffix: string, body: unknown) => {
    const result = await json(harness.admin, root + suffix, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  return {
    ...harness,
    post,
    preview: async (...args: Parameters<typeof selection>) =>
      previewOrderOutput.parse(await post("/preview", selection(...args))),
    record: (...lines: ReturnType<typeof orderLine>[]) =>
      post("", { ...orderPayload, lines }),
    attach: async (
      revision: number,
      index: number,
      input: object,
      stock_per_unit = "1",
      key = identity,
    ) => {
      const target = {
        ...key,
        expected_revision: revision,
        source_line_id: `line-${index}`,
      };
      const { setup_hash } = await post("/lines/setup", { ...target, input });
      await post("/lines/attach", {
        ...target,
        expected_revision: revision + 1,
        setup_hash,
        stock_per_unit,
        shelf_life_days: null,
      });
    },
  };
}

test("mapped rows group in stored order and the hash binds fresh evidence and selection", async (context) => {
  const { preview, record, complete, grocery, userId, database, post } =
    await fixture(context);
  const mappedLine = (index: number) => ({
    ...orderLine(index, "100000"),
    issuer_product_id: index === 2 || index === 3 ? "waiting" : "shared",
    pack_text: "one tin",
  });
  const lines = [
    mappedLine(0),
    mappedLine(1),
    mappedLine(2),
    mappedLine(3),
    mappedLine(4),
  ] as const;
  await record(lines[1], lines[0], lines[3], lines[2], lines[4]);
  const mapping = {
    ...(await complete()),
    key: { kind: "store", issuer: identity.issuer, productId: "shared" },
    packText: "one tin",
    stockPerUnitMicros: 1,
    shelfLifeDays: null,
  } as const;
  grocery.saveMapping(userId, mapping);
  grocery.saveMapping(userId, {
    ...mapping,
    key: { ...mapping.key, productId: "waiting" },
  });
  const first = await preview(1, 2, 1, 0);
  assert.equal(first.plans.length, 1, JSON.stringify(first.waiting));
  assert.deepEqual(first.plans[0]?.line_ids, ["line-1", "line-0", "line-2"]);
  assert.equal(first.plans[0]?.summary.amount, 0.3);
  assert.deepEqual(await preview(1, 0, 1, 2), first);
  assert.notEqual((await preview(1, 0, 1)).snapshot_hash, first.snapshot_hash);
  database
    .prepare(
      "UPDATE grocery_order_lines SET purchased_date = ? WHERE issuer_product_id = ?",
    )
    .run("2026-12-02", "waiting");
  const changed = await preview(1, 0, 1, 2, 3);
  assert.deepEqual(changed.waiting, [
    { source_line_id: "line-3", reason: "second_plan_for_food" },
    { source_line_id: "line-2", reason: "second_plan_for_food" },
  ]);
  assert.notEqual(changed.snapshot_hash, first.snapshot_hash);
  assert.notEqual(changed.snapshot_hash, null);
  database
    .prepare(
      "UPDATE grocery_mappings SET details = json_set(details, '$.stockPerUnitMicros', ?) WHERE json_extract(details, '$.key.productId') = ?",
    )
    .run(2, "waiting");
  const updated = await preview(1, 0, 1, 2, 3);
  assert.deepEqual(updated.plans, changed.plans);
  assert.deepEqual(updated.waiting, changed.waiting);
  assert.notEqual(updated.snapshot_hash, changed.snapshot_hash);
  assert.equal(
    previewOrderOutput.safeParse({ ...first, generation: 1 }).success,
    false,
  );
  await post("/amend", {
    ...identity,
    expected_revision: 1,
    lines: [
      { ...lines[0], delivered_quantity: "5000000000" },
      { ...lines[1], delivered_quantity: "5000000000" },
      { ...lines[4], delivered_quantity: "0.000001" },
    ],
  });
  assert.deepEqual(await preview(2, 0, 1, 4), {
    snapshot_id: null,
    snapshot_hash: null,
    revision: 2,
    plans: [],
    waiting: [1, 0, 4].map((index) => ({
      source_line_id: `line-${index}`,
      reason: "amount_not_exact",
    })),
  });
});

test("sibling refusals keep the earliest row and distinguish creates, food and overlap", async (context) => {
  const setup = await fixture(context);
  const { attach, preview, record, routes, post, admin, database, complete } =
    setup;
  await record(
    ...Array.from({ length: 7 }, (_, index) => ({
      ...orderLine(index, "0.1"),
      ...([4, 6].includes(index) && { barcode: "12345670" }),
    })),
  );
  routes["/objects/quantity_units"] = [];
  routes["/objects/locations"] = [];
  routes["/objects/products"] = [];
  const creations = {
    unit: {
      create: { name: "Example measure", name_plural: "Example measures" },
    },
    location: { create: { name: "Example bin" } },
    product: { create: { name: "Example soup pack" } },
  };
  await attach(1, 0, { ...descriptors, ...creations });
  for (const [index, kind] of (
    ["unit", "location", "product"] as const
  ).entries()) {
    await attach(3 + index * 2, index + 1, {
      ...descriptors,
      ...(kind === "unit" && {
        product: { create: { name: "Example sibling pack" } },
      }),
      [kind]: creations[kind],
    });
  }
  await attach(9, 4, descriptors);
  await attach(11, 5, descriptors);
  await attach(13, 6, {
    ...descriptors,
    food: { create: { ...descriptors.food.create, name: "Example broth" } },
    product: { create: { name: "Example broth pack" } },
  });
  const body = await preview(15, 6, 5, 4, 3, 2, 1, 0);
  assert.deepEqual(
    body.plans.map(({ line_ids }) => line_ids),
    [["line-0"], ["line-4"]],
  );
  assert.deepEqual(body.waiting.at(-1), {
    source_line_id: "line-6",
    reason: "sibling_overlap",
  });
  assert.deepEqual(
    body.waiting.map(({ reason }) => reason),
    [
      "sibling_create_name",
      "sibling_create_name",
      "sibling_create_name",
      "sibling_overlap",
      "sibling_overlap",
    ],
  );
  await complete();
  const paused = Promise.withResolvers<void>();
  context.mock.method(setup.grocery, "runFrozen", () => paused.promise);
  context.after(() => paused.resolve());
  const first = selection(15, 6, 5, 4, 3, 2, 1, 0);
  const { snapshot_id, snapshot_hash } = body;
  await post("/confirm", { ...first, snapshot_id, snapshot_hash });
  const key = { ...identity, source_order_id: "receipt-2" };
  await post("", { ...orderPayload, ...key, lines: [orderLine(0)] });
  const product = { create: { name: "Example pouch" } };
  await attach(1, 0, { ...descriptors, ...creations, product }, "1", key);
  const second = { ...selection(3, 0), ...key };
  const token = await post("/preview", second);
  const { snapshot_id: id, snapshot_hash: hash } = token;
  const input = { ...second, snapshot_id: id, snapshot_hash: hash };
  const count = database.prepare("SELECT count(*) FROM grocery_freezes");
  const open = database.prepare(`INSERT INTO grocery_requests
    SELECT NULL, r.user_id, coalesce(?, p.runner_id), p.plan_hash, json_set(p.plan, ?, json('{"id":1}')),
      r.generation, r.url, r.username, r.restore_nonce, r.food_id, r.food_fingerprint, 'open', r.created_at, r.updated_at
    FROM grocery_requests r, grocery_freeze_plans p WHERE r.id = 1 AND p.number = 1`);
  const finish =
    "UPDATE grocery_requests SET state = 'completed' WHERE state = 'open'";
  const cases = {
    unrequested: [],
    runner: [null, "$.location"],
    unit: ["00000000-0000-4000-8000-000000000007", "$.location"],
    location: ["00000000-0000-4000-8000-000000000008", "$.unit"],
    malformed: [],
  } as const;
  const release = "UPDATE grocery_freezes SET state = 'released'";
  const malformed = `UPDATE grocery_freezes SET state = 'frozen';
    INSERT INTO grocery_freeze_plans SELECT freeze_id, 3, plan_hash, '{}', 'r0000000-0000-4000-8000-000000000009'
    FROM grocery_freeze_plans WHERE number = 1;
    UPDATE grocery_freeze_lines SET plan_number = 3 WHERE plan_number = 1;`;
  for (const [name, [mutationId, replace]] of Object.entries(cases))
    await context.test(name, async () => {
      if (mutationId) database.exec(release);
      if (name === "malformed") database.exec(malformed);
      if (replace) open.run(mutationId, replace);
      const { status, body } = await json(admin, `${root}/confirm`, input);
      assert.equal(status, 409);
      assert.equal(body.error?.code, "grocery_order_overlap");
      assert.equal(count.pluck().get(), 1);
      database.exec(finish);
    });
});

test("split receipt totals must agree at scale 1e12, including amounts a float sum accepts", () => {
  const add = {
    amount: 0.3,
    location_id: 3,
    best_before_date: "2999-12-31",
    purchased_date: "2026-01-01",
  };
  const tenth = 100_000_000_000n;
  assert.equal(
    exactGroupedReceipt(add, 1, 3n * tenth, [tenth, tenth, tenth]),
    true,
  );
  assert.equal(
    exactGroupedReceipt(add, 1, 3n * tenth, [tenth, tenth, 99_999_000_000n]),
    false,
  );
  const half = 5_000_000_000_000_000n;
  assert.equal(
    exactGroupedReceipt({ ...add, amount: 10_000 }, 1, half * 2n, [
      half,
      half - 1n,
    ]),
    false,
  );
});

test("preview admits only browser owners and refuses invalid selections and an intervening amendment", async (context) => {
  const { admin, member, app, record, attach, post, hold } =
    await fixture(context);
  const input = selection(3, 0);
  const path = `${root}/preview`;
  assert.equal((await json(member, path, input)).status, 403);
  const headers = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  assert.equal(
    (
      await app.request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      })
    ).status,
    403,
  );
  for (const mode of ["access", "fallback"] as const)
    assert.equal(
      agentOperationsFor(mode).some(
        ({ name }) => name === "preview_grocery_order",
      ),
      false,
    );
  for (const body of [
    { ...input, extra: true },
    selection(3, 0, 0),
    selection(3),
    selection(3, ...Array.from({ length: 61 }, (_, index) => index)),
  ])
    assert.equal((await json(admin, path, body)).status, 400);
  const config = loadConfig({ DATABASE_URL: ":memory:" });
  for (const [configured, code] of [
    [false, "pantry_disabled"],
    [true, "pantry_unavailable"],
  ] as const) {
    const fallback = await twoUsers(context, "fallback", {
      config: { ...config, ...(configured && { grocy }) },
      ...(configured && {
        pantry: new Proxy({} as never, {
          get: () => assert.fail("Unexpected pantry read"),
        }),
        stock: disabledStock,
      }),
    });
    assert.deepEqual(await json(fallback.admin, path, input), {
      status: 503,
      body: { error: { code } },
    });
  }
  await record(orderLine(0), orderLine(1));
  await attach(1, 0, descriptors);
  assert.equal((await json(admin, path, selection(3, 2))).status, 404);
  const paused = hold("/objects/products/1");
  const pending = json(admin, path, input);
  try {
    await paused.reached;
    await post("/amend", {
      ...identity,
      expected_revision: 3,
      lines: [orderLine(1, "2")],
    });
  } finally {
    paused.release();
  }
  assert.deepEqual(await pending, {
    status: 409,
    body: { error: { code: "grocery_order_changed" } },
  });
  assert.deepEqual(await json(admin, path, input), {
    status: 409,
    body: { error: { code: "grocery_order_changed" } },
  });
  const reset = hold("/objects/products/1");
  const beforeReset = json(admin, path, selection(4, 0));
  try {
    await reset.reached;
    assert.equal(
      (await json(admin, "/api/pantry/connection/reset", { replaced: true }))
        .status,
      200,
    );
  } finally {
    reset.release();
  }
  assert.deepEqual(await beforeReset, {
    status: 409,
    body: { error: { code: "grocery_connection_changed" } },
  });
});
