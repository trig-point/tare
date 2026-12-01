import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { createGroceryService } from "../src/grocery/flow.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import {
  agentOperations,
  agentOperationsFor,
} from "../src/operations/index.ts";
import { isGroceryOperation, isPantryOperation } from "../src/pantry/egress.ts";
import { createOffAdapter } from "../src/sources/off.ts";
import { createUsdaAdapter } from "../src/sources/usda.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService, grocy, json } from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const path = "/api/pantry/groceries/batch";
const barcode = { code: "04252614", amount: 2, format: "upc_e" };
const name = "Example pantry crisps";
const clock = { now: () => auth.issuedAt };
const miss = { status: "ok", records: [], rejected: 0 } as const;
const choice = { source: "usda", fdc_id: 7001 } as const;
const usdaFood = {
  fdcId: choice.fdc_id,
  dataType: "Foundation",
  description: name,
  foodNutrients: [{ nutrientId: 1003, value: 3, unitName: "G" }],
};
const expanded = "0042100005264";
const product = {
  code: expanded,
  product_name: name,
  nutrition_data_per: "100g",
  nutriments: { "energy-kcal_100g": 120 },
};
type Batch = { id: number; revision: number; lines: { revision: number }[] };
const version = (batch: Batch) => ({
  batch_id: batch.id,
  batch_revision: batch.revision,
});
const versions = (batch: Batch) => ({
  ...version(batch),
  line: 1,
  line_revision: batch.lines[0]?.revision,
});
async function denied(
  response: Promise<Awaited<ReturnType<typeof json>>>,
  status: number,
  code: string,
) {
  const result = await response;
  assert.deepEqual([result.status, result.body.error?.code], [status, code]);
}
async function setup(
  context: TestContext,
  mode: "access" | "fallback" = "fallback",
  vendorProduct = product,
) {
  const identity = mode === "access" ? auth.accessConfig.identity : { mode };
  const config = { ...auth.accessConfig, identity, grocy };
  const fetch = async () => Response.json(usdaFood);
  const lookup = {
    usda: createUsdaAdapter({ usdaApiKey: "fixture-key" }, { fetch }),
    off: createOffAdapter({
      userAgent: "Tare/1.0 (example@example.com)",
      fetch: async () => Response.json({ status: 1, product: vendorProduct }),
    }),
  };
  const late = <Value extends object>(get: () => Value) =>
    new Proxy({} as Value, { get: (_target, key) => Reflect.get(get(), key) });
  const harness = await twoUsers(context, mode, {
    config,
    lookup,
    stock: disabledStock,
    pantry: late(() => pantry),
    grocery: late(() => grocery),
  });
  const { database, admin } = harness;
  const options = {
    database,
    config: config.grocy,
    ownerId: admin.user.id,
    clock,
  };
  const pantry = createPantryService(options);
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient(options),
    refresh: async () => {},
  });
  const request = (suffix = "", body?: unknown) =>
    json(admin, path + suffix, body);
  const post = (action: string, batch: Batch, fields = {}) =>
    request(`/${action}`, { ...versions(batch), ...fields });
  const initial = await request("/draft", {
    batch_id: null,
    batch_revision: null,
    line: null,
    line_revision: null,
    fields: { name },
  });
  assert.equal(initial.status, 200);
  const { batch } = initial.body;
  return { ...harness, config, lookup, request, post, initial: batch };
}

test("scan stages candidates and a pick outside them is refused", async (context) => {
  const { post, initial, lookup, database } = await setup(context);
  const scans = context.mock.method(lookup.off, "lookupBarcode");
  const fetch = context.mock.method(lookup.usda, "fetchCandidate");
  const scanned = await post("scan", initial, barcode);
  assert.equal(scans.mock.calls[0]?.arguments[0], expanded);
  const batch = scanned.body.batch;
  const { candidates, barcode: stored, barcode_format } = batch.lines[0].draft;
  assert.deepEqual(stored, { code: barcode.code, amount: 2 });
  assert.equal(barcode_format, "upc_e");
  const { source, source_food_id } = candidates[0];
  const pick = { choice: { source, source_food_id } };
  await denied(post("pick", batch, { choice }), 400, "invalid_request");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(
    database
      .prepare("SELECT id FROM source_foods WHERE source = ?")
      .all("usda"),
    [],
  );
  const picked = await post("pick", batch, pick);
  assert.equal(picked.body.batch.lines[0].draft.picked_source.kcal, 120);
  const rescanned = await post("scan", picked.body.batch, {
    code: "EXAMPLE9",
    amount: 1,
  });
  assert.equal(scans.mock.callCount(), 1);
  const replaced = rescanned.body.batch;
  assert.equal(replaced.lines[0].draft.picked_source, undefined);
  assert.ok(replaced.lines[0].blockers.includes("lookup_needs_label"));
  await denied(post("pick", replaced, pick), 400, "invalid_request");
});

test("scan validates formats, retail keys and pack amount before lookup", async (context) => {
  const { post, initial, lookup } = await setup(context);
  const reply = async () => miss;
  const scans = context.mock.method(lookup.off, "lookupBarcode", reply);
  const input = { code: "12345670", amount: 1 };
  for (const fields of [
    { format: "unknown" },
    { amount: undefined },
    { code: "" },
    { extra: true },
  ])
    await denied(
      post("scan", initial, { ...input, ...fields }),
      400,
      "invalid_request",
    );
  for (const [code, reason] of [
    ["12345671", "barcode_check_digit"],
    ["123456789", "barcode_not_retail"],
  ] as const)
    await denied(post("scan", initial, { ...input, code }), 400, reason);
  const first = await post("scan", initial, input);
  const second = await post("scan", first.body.batch, {
    ...input,
    format: null,
  });
  assert.equal(second.body.batch.lines[0].draft.barcode_format, null);
  const codes = scans.mock.calls.map(({ arguments: [code] }) => code);
  assert.deepEqual(codes, [input.code, input.code]);
  const fields = { name: null, barcode: null };
  const { body } = await post("draft", second.body.batch, { fields });
  await denied(post("scan", body.batch, input), 400, "invalid_request");
});

test("lookup miss is definite only with two clean vendor results", async (context) => {
  const { post, initial, lookup, database } = await setup(context);
  context.mock.method(lookup.usda, "search", async () => miss);
  let batch = initial;
  const results = [
    miss,
    { status: "unconfigured" },
    { status: "unavailable", reason: "network" },
    { status: "rate_limited", retryAfterMs: 1 },
    { ...miss, rejected: 1 },
  ] as const;
  for (const result of results) {
    const reply = async () => result;
    const mock = context.mock.method(lookup.off, "lookupBarcode", reply);
    batch = (await post("scan", batch, barcode)).body.batch;
    mock.mock.restore();
    const blocker =
      result === miss ? "lookup_definite_miss" : "lookup_needs_label";
    const { draft, blockers } = batch.lines[0];
    assert.equal(
      draft.lookup.result,
      result === miss ? "no_match" : "needs_label",
    );
    assert.ok(blockers.includes(blocker));
  }
  database
    .prepare(
      "INSERT INTO source_foods (source, source_key, name, provenance, fetched_at, barcode, kcal) VALUES ('off', ?, ?, 'label', ?, ?, 120)",
    )
    .run("fixture", name, auth.issuedAt.toISOString(), expanded);
  const cached = (await post("scan", batch, barcode)).body.batch.lines[0];
  assert.equal(cached.draft.lookup.sources.off, "not_called");
  assert.ok(cached.blockers.includes("lookup_needs_label"));
});

function stageUsda(database: Awaited<ReturnType<typeof setup>>["database"]) {
  const candidates = JSON.stringify([{ ...choice, name }]);
  database
    .prepare(
      "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.candidates', json(?))",
    )
    .run(candidates);
}

test("USDA pick fetches an uncached choice once and reuses its row with USDA disabled", async (context) => {
  const { post, initial, lookup, database, request } = await setup(context);
  const fetch = context.mock.method(lookup.usda, "fetchCandidate");
  stageUsda(database);
  const picked = await post("pick", initial, { choice });
  assert.ok(picked.body.batch.lines[0].blockers.includes("missing_kcal"));
  const confirmed = await post("draft", picked.body.batch, {
    fields: {
      quantity_per_serving: 100,
      kcal: 120,
      stock_intent: {
        unit: { id: 1 },
        stock_unit: "g",
        location: { id: 1 },
        product: { id: 1 },
        binding: null,
      },
    },
  });
  const snapshot = confirmed.body.batch.lines[0];
  assert.ok(!snapshot.blockers.includes("serving_quantity_needs_confirmation"));
  database
    .prepare("UPDATE source_foods SET serving_size = ? WHERE source = 'usda'")
    .run(50);
  const stale = (await request()).body.batch.lines[0];
  assert.ok(stale.blockers.includes("serving_quantity_needs_confirmation"));
  assert.ok(stale.blockers.includes("missing_kcal"));
  assert.equal(stale.draft.picked_source.serving_size, 100);
  lookup.usda.configured = false;
  const repicked = await post("pick", confirmed.body.batch, { choice });
  assert.equal(repicked.status, 200);
  const cached = repicked.body.batch.lines[0];
  assert.equal(cached.draft.picked_source.serving_size, 50);
  assert.equal(cached.draft.ratio_fingerprint, stale.draft.ratio_fingerprint);
  for (const blocker of ["serving_quantity_needs_confirmation", "missing_kcal"])
    assert.ok(cached.blockers.includes(blocker));
  assert.equal(fetch.mock.callCount(), 1);
});

test("a revision change during lookup is refused without another vendor call or draft write", async (context) => {
  const { initial, request, post, lookup, database } = await setup(context);
  let batch = initial;
  const empty = async () => miss;
  const off = context.mock.method(lookup.off, "lookupBarcode", empty);
  const early = context.mock.method(lookup.usda, "search");
  await denied(
    post("scan", { ...initial, revision: 0 }, barcode),
    409,
    "grocery_batch_changed",
  );
  assert.equal(early.mock.callCount(), 0);
  early.mock.restore();
  for (const change of ["line", "batch", "reset"]) {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = context.mock.method(lookup.usda, "search", async () => {
      reached.resolve();
      await release.promise;
      return miss;
    });
    const pending = post("scan", batch, barcode);
    await reached.promise;
    if (change === "reset")
      database.exec("UPDATE pantry_connection SET reset_required = 1");
    else {
      const edit = change === "line" ? {} : { line: null, line_revision: null };
      const edited = await post("draft", batch, {
        ...edit,
        fields: { name: "Example renamed food" },
      });
      assert.equal(edited.status, 200);
      batch = edited.body.batch;
    }
    const before = await request();
    release.resolve();
    const code =
      change === "reset"
        ? "grocery_connection_changed"
        : "grocery_batch_changed";
    await denied(pending, 409, code);
    assert.deepEqual(await request(), before);
    held.mock.restore();
  }
  assert.equal(off.mock.callCount(), 0);
});

test("scan and pick trim a 300-character vendor name", async (context) => {
  const vendorName = `${"Example ".repeat(37)}food`;
  const { initial, post } = await setup(context, "fallback", {
    ...product,
    product_name: vendorName,
  });
  const scanned = await post("scan", initial, barcode);
  assert.equal(scanned.status, 200);
  const { batch } = scanned.body;
  const [candidate] = batch.lines[0].draft.candidates;
  assert.equal(candidate.name, vendorName.slice(0, 255));
  const { source, source_food_id } = candidate;
  const picked = await post("pick", batch, {
    choice: { source, source_food_id },
  });
  assert.equal(picked.status, 200);
  assert.equal(
    picked.body.batch.lines[0].draft.picked_source.name,
    candidate.name,
  );
});

for (const vendor of ["fetchCandidate", "lookupBarcode"] as const)
  test(`a revision change during ${vendor} prevents draft and cache writes`, async (context) => {
    const { initial, request, post, lookup, database } = await setup(context);
    let batch = initial;
    const hold = <Result>(reply: () => Promise<Result>) => {
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      return {
        reached: reached.promise,
        release: release.resolve,
        async reply() {
          reached.resolve();
          await release.promise;
          return reply();
        },
      };
    };
    for (const change of ["line", "batch", "reset"]) {
      if (vendor === "fetchCandidate") stageUsda(database);
      const pick = hold(() => realFetch(choice.fdc_id));
      const scan = hold(() => realScan(expanded));
      const realFetch = lookup.usda.fetchCandidate;
      const realScan = lookup.off.lookupBarcode;
      const mock =
        vendor === "fetchCandidate"
          ? context.mock.method(lookup.usda, vendor, pick.reply)
          : context.mock.method(lookup.off, vendor, scan.reply);
      const pending =
        vendor === "fetchCandidate"
          ? post("pick", batch, { choice })
          : post("scan", batch, barcode);
      const held = vendor === "fetchCandidate" ? pick : scan;
      await held.reached;
      try {
        if (change === "reset")
          database.exec("UPDATE pantry_connection SET reset_required = 1");
        else {
          const edit =
            change === "line" ? {} : { line: null, line_revision: null };
          const edited = await post("draft", batch, {
            ...edit,
            fields: { name: "Example revised line" },
          });
          assert.equal(edited.status, 200);
          batch = edited.body.batch;
        }
        const before = await request();
        held.release();
        const code =
          change === "reset"
            ? "grocery_connection_changed"
            : "grocery_batch_changed";
        await denied(pending, 409, code);
        assert.deepEqual(await request(), before);
        assert.deepEqual(
          database.prepare("SELECT id FROM source_foods").all(),
          [],
        );
      } finally {
        held.release();
        mock.mock.restore();
      }
    }
  });

test("scan and pick refuse unsafe vendor names before writing evidence", async (context) => {
  const secret = "invented-vendor-secret";
  const { initial, post, request, config, database } = await setup(
    context,
    "fallback",
    { ...product, product_name: secret },
  );
  config.usdaApiKey = secret;
  await denied(post("scan", initial, barcode), 400, "grocery_text_refused");
  assert.deepEqual((await request()).body.batch, initial);
  database.prepare("UPDATE source_foods SET name = ?").run(name);
  const scanned = await post("scan", initial, barcode);
  assert.equal(scanned.status, 200);
  const { batch } = scanned.body;
  const [{ source, source_food_id }] = batch.lines[0].draft.candidates;
  database
    .prepare("UPDATE source_foods SET name = ? WHERE id = ?")
    .run(secret, source_food_id);
  await denied(
    post("pick", batch, { choice: { source, source_food_id } }),
    400,
    "grocery_text_refused",
  );
  assert.deepEqual((await request()).body.batch, batch);
});

test("egress refuses before lookup and withholds a batch when a key is configured later", async (context) => {
  const { initial, request, post, lookup, config } = await setup(context);
  const calls = context.mock.method(lookup.usda, "search");
  config.usdaApiKey = barcode.code;
  await denied(post("scan", initial, barcode), 400, "grocery_text_refused");
  assert.deepEqual((await request()).body.batch, initial);
  config.usdaApiKey = name;
  await denied(post("scan", initial, barcode), 400, "grocery_text_refused");
  const { lines, revision, withheld } = (await request()).body.batch;
  assert.deepEqual([lines, revision, withheld], [[], initial.revision, true]);
  assert.equal(calls.mock.callCount(), 0);
});

test("scan and pick are owner-only browser operations", async (context) => {
  const harness = await setup(context, "access");
  const { post, initial, member, app, admin, config } = harness;
  await auth.mcpSession(context, harness, admin.user.id);
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const inputs = { scan: barcode, pick: { choice } };
  for (const [action, fields] of Object.entries(inputs)) {
    const route = `${path}/${action}`;
    const input = { ...versions(initial), ...fields };
    const body = JSON.stringify(input);
    const service = await app.request(route, { headers, method: "POST", body });
    await auth.rejection(service, 403, "forbidden");
    await denied(json(member, route, input), 403, "forbidden");
    const operation = `${action}_grocery_line`;
    assert.ok(isPantryOperation(operation) && isGroceryOperation(operation));
    const agents = [
      ...agentOperations,
      ...agentOperationsFor("access"),
      ...agentOperationsFor("fallback"),
    ];
    assert.ok(agents.every(({ name }) => name !== operation));
  }
  Object.assign(config, { grocy: null });
  for (const [action, fields] of Object.entries(inputs))
    await denied(post(action, initial, fields), 503, "pantry_disabled");
});
