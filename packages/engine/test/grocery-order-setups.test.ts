import assert from "node:assert/strict";
import {
  bestBefore,
  orderAmount,
  receiptMatches,
} from "../src/grocery/order-amounts.ts";
import {
  classifyLineBarcode,
  stageOutput,
} from "../src/grocery/order-setups.ts";
import { readOrderLines } from "../src/queries/grocery/read-order-lines.ts";
import { readStagedSetup } from "../src/queries/grocery/read-staged-setup.ts";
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
import { twoUsers } from "./support/two-users.ts";

const root = "/api/pantry/groceries/orders";
const setupInput = {
  food: {
    create: {
      name: "Example crisps",
      serving_size: 10,
      serving_unit: "g",
      kcal: 20,
      provenance: "label",
      source: "Example label",
    },
  },
  unit: { id: 4 },
  location: { id: 3 },
  product: { id: 1 },
  quantity_per_serving: 1,
};
const line = (expected_revision: number, source_line_id = "line-0") => ({
  ...identity,
  expected_revision,
  source_line_id,
});
const stage = (revision: number, id?: string) => ({
  ...line(revision, id),
  input: setupInput,
});
const attach = (revision: number, setup_hash: string, id?: string) => ({
  ...line(revision, id),
  setup_hash,
  stock_per_unit: "0.5",
  shelf_life_days: 1,
});
const scan = (revision: number, code = "12345670") => ({
  ...line(revision),
  code,
});
const check = (
  response: Awaited<ReturnType<typeof json>>,
  status: number,
  code?: string,
) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  if (code) assert.equal(response.body.error.code, code);
  return response.body;
};

test("linked amounts recover the approved decimal and match independently split receipts", () => {
  const tenth = 100_000_000_000n;
  const total = 3n * tenth;
  const add = {
    amount: 0.3,
    purchased_date: "2024-02-29",
    best_before_date: "2999-12-31",
    location_id: 3,
  };
  assert.equal(orderAmount(total), 0.3);
  assert.equal(orderAmount(1n), 1e-12);
  assert.equal(orderAmount(1_000_000_000_000_000_001n), null);
  assert.equal(orderAmount(0n), null);
  assert.equal(receiptMatches(add, 1, total, [tenth, tenth, tenth]), true);
  assert.equal(
    receiptMatches(add, 1, total, [tenth, tenth, tenth - 1_000_000n]),
    false,
  );
  assert.equal(bestBefore("2024-02-28", 1), "2024-02-29");
  assert.equal(bestBefore("2024-02-29", 1), "2024-03-01");
  assert.equal(bestBefore("9999-12-31", 1), null);
});

test("fallback stage and attach bind target revisions and reject a mismatched stock add", async (context) => {
  const { admin, database, grocery } = await mappingHarness(
    context,
    "fallback",
    enabled,
  );
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const delivery = "2024-02-29T23:59:59Z";
  const order = check(
    await post("", {
      ...orderPayload,
      placed_at: delivery,
      delivered_at: delivery,
      lines: [orderLine(0), orderLine(1)],
    }),
    200,
  );
  const stored = () => readOrderLines(database, { order_id: order.order_id });
  const bound = () =>
    database
      .prepare(
        "SELECT line_id, line_revision_seen FROM grocery_line_attachments ORDER BY line_id",
      )
      .all();
  const staged = check(await post("/lines/setup", stage(1)), 200);
  assert.equal(staged.revision, 2);
  assert.deepEqual(staged.lines[0].revision, 2);
  const [first] = stored();
  assert.ok(first);
  const row = readStagedSetup(database, { line_id: first.id });
  assert.equal(row?.input_hash, staged.setup_hash);
  assert.equal(row?.order_revision_seen, 2);
  check(
    await post("/lines/attach", attach(2, "f".repeat(64))),
    409,
    "grocery_setup_changed",
  );
  const linked = grocery.proposeLinked;
  grocery.proposeLinked = async (...args) => {
    const result = await linked(...args);
    assert.ok(result.plan);
    assert.equal(result.plan.purchased_date, "2024-02-29");
    assert.equal(result.plan.best_before_date, "2024-03-01");
    return { ...result, plan: { ...result.plan, amount: 9 } };
  };
  check(
    await post("/lines/attach", attach(2, staged.setup_hash)),
    409,
    "grocery_plan_mismatch",
  );
  assert.deepEqual(bound(), []);
  grocery.proposeLinked = linked;
  assert.equal(
    check(await post("/lines/attach", attach(2, staged.setup_hash)), 200)
      .revision,
    3,
  );
  const second = check(await post("/lines/setup", stage(3, "line-1")), 200);
  check(
    await post("/lines/attach", attach(4, second.setup_hash, "line-1")),
    200,
  );
  assert.deepEqual(
    bound(),
    stored().map(({ id, revision }) => ({
      line_id: id,
      line_revision_seen: revision,
    })),
  );
  check(await post("/lines/scan", scan(5)), 200);
  assert.notEqual(
    (bound()[0] as { line_revision_seen: number }).line_revision_seen,
    stored()[0]?.revision,
  );
  check(
    await post("/amend", {
      ...identity,
      expected_revision: 6,
      lines: [{ ...orderLine(0), issuer_product_id: "new-sku" }],
    }),
    200,
  );
  const [amended] = stored();
  assert.ok(amended);
  assert.notEqual(amended.scanned_revision, amended.revision);
  check(await post("/lines/setup", stage(7)), 200);
  assert.equal(bound().length, 1);
  check(await post("/lines/detach", line(8)), 404, "grocery_setup_missing");
  check(await post("/lines/detach", line(8, "line-1")), 200);
  check(
    await post("/lines/attach", attach(9, staged.setup_hash)),
    409,
    "grocery_order_changed",
  );
  check(await post("/lines/setup", stage(8)), 409, "grocery_order_changed");
  check(
    await post("/lines/setup", {
      ...stage(9),
      input: { ...setupInput, amount: 1 },
    }),
    400,
    "invalid_request",
  );
  for (const state of [
    "held",
    "ignored",
    "frozen",
    "binding_pending",
    "needs_attention",
    "stocked",
  ]) {
    database.prepare("UPDATE grocery_order_lines SET state = ?").run(state);
    for (const [suffix, input] of [
      ["setup", stage(9)],
      ["attach", attach(9, staged.setup_hash)],
      ["detach", line(9)],
      ["scan", scan(9)],
    ] as const)
      check(await post(`/lines/${suffix}`, input), 409, "grocery_line_locked");
  }
});

test("Access MCP stages, only browser scans or attaches, and reset fences a held proposal", async (context) => {
  const harness = await mappingHarness(context, "access", enabled);
  const { admin, app, database, hold, member, userId } = harness;
  const post = (suffix: string, body: unknown) =>
    json(admin, root + suffix, body);
  const order = check(
    await post("", { ...orderPayload, lines: [orderLine(0), orderLine(1)] }),
    200,
  );
  const client = await mcpSession(context, harness, userId);
  const result = await client.callTool({
    name: "stage_grocery_setup",
    arguments: stage(1),
  });
  const { setup_hash: hash } = stageOutput.parse(result.structuredContent);
  const headers = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const disabled = await twoUsers(context, "fallback", {
    groceryOrderIssuers: enabled,
  });
  for (const [suffix, input] of [
    ["setup", stage(2)],
    ["attach", attach(2, hash)],
    ["detach", line(2)],
    ["scan", scan(2)],
  ] as const) {
    const path = `${root}/lines/${suffix}`;
    check(await json(disabled.admin, path, input), 503, "pantry_disabled");
    check(await json(member, path, input), 403, "forbidden");
    if (suffix !== "setup") {
      const refused = await app.request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      });
      check(
        { status: refused.status, body: await refused.json() },
        403,
        "forbidden",
      );
    }
  }
  check(await post("/lines/attach", attach(2, hash)), 200);
  for (const [code, reason] of [
    ["12345671", "barcode_check_digit"],
    ["21234567", "barcode_prefix"],
    ["SKU1", "barcode_not_retail"],
    ["12345678901", "barcode_not_retail"],
  ])
    check(await post("/lines/scan", scan(3, code)), 400, reason);
  check(await post("/lines/scan", scan(3)), 200);
  check(
    await post("/lines/scan", { ...scan(4, "04252614"), format: "upc_e" }),
    200,
  );
  assert.partialDeepStrictEqual(
    readOrderLines(database, { order_id: order.order_id })[0],
    {
      scanned_barcode: "04252614",
      scanned_format: "upc_e",
      scanned_revision: 5,
    },
  );
  assert.deepEqual(classifyLineBarcode("04252614", "upc_e"), {
    kind: "retail",
    key: "00042100005264",
  });
  const staged = check(await post("/lines/setup", stage(5, "line-1")), 200);
  const paused = hold("/objects/products/1");
  const pending = post("/lines/attach", attach(6, staged.setup_hash, "line-1"));
  try {
    await paused.reached;
    check(
      await json(admin, "/api/pantry/connection/reset", { replaced: true }),
      200,
    );
  } finally {
    paused.release();
  }
  check(await pending, 409, "grocery_connection_changed");
  for (const table of ["grocery_line_attachments", "grocery_staged_setups"]) {
    assert.deepEqual(database.prepare(`SELECT id FROM ${table}`).all(), []);
  }
  check(
    await post("/lines/attach", attach(6, staged.setup_hash, "line-1")),
    404,
    "grocery_setup_missing",
  );
  check(
    await post("/lines/setup", {
      ...stage(6),
      input: { ...setupInput, product: { create: { name: grocy.apiKey } } },
    }),
    400,
    "invalid_request",
  );
});
