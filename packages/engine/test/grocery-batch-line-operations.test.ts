import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openDatabase } from "../src/db.ts";
import {
  acquireGroceryBatchLease,
  leaseMilliseconds,
  releaseGroceryBatchLease,
} from "../src/grocery/batch-lease.ts";
import { recoverBatchLine } from "../src/grocery/batch-recovery.ts";
import { readGroceryBatch } from "../src/grocery/batch-store.ts";
import { createGroceryService } from "../src/grocery/flow.ts";
import { groceryPlan } from "../src/grocery/proposal.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import { readGrocery } from "../src/grocery/store.ts";
import { createGrocyClient } from "../src/grocy/client.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { addSourceFood } from "../src/lookup/index.ts";
import {
  agentOperations,
  agentOperationsFor,
} from "../src/operations/index.ts";
import { OperationError } from "../src/operations/registry.ts";
import { isGroceryOperation, isPantryOperation } from "../src/pantry/egress.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { retireBatchRequest } from "../src/queries/grocery/retire-batch-request.ts";
import { markBackup } from "../src/queries/pantry/mark-backup.ts";
import { createOffAdapter } from "../src/sources/off.ts";
import { createUsdaAdapter } from "../src/sources/usda.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  grocyFetch,
  json,
} from "./support/pantry-fake.ts";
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
const versions = (batch: Batch, line = 1) => ({
  ...version(batch),
  line,
  line_revision: batch.lines[line - 1]?.revision,
});
async function denied(
  response: Promise<Awaited<ReturnType<typeof json>>>,
  status: number,
  code: string,
) {
  const result = await response;
  assert.deepEqual([result.status, result.body.error?.code], [status, code]);
}
const invalid = (response: Parameters<typeof denied>[0]) =>
  denied(response, 400, "invalid_request");

async function setup(
  context: TestContext,
  mode: "access" | "fallback" = "fallback",
  vendorProduct = product,
  usda = usdaFood,
) {
  const identity = mode === "access" ? auth.accessConfig.identity : { mode };
  const config = { ...auth.accessConfig, identity, grocy };
  const fetch = async () => Response.json(usda);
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
  const vendor = grocyFetch({
    "/system/info": { grocy_version: { Version: "4.7.1" } },
    "/objects/quantity_units/1": { ...unit, name_plural: "g", active: 1 },
    "/objects/locations/1": { id: 1, name: "Shelf", active: 1 },
    "/objects/products": [],
    "/objects/product_barcodes": [],
  });
  const pantry = createPantryService({
    ...options,
    client: createGrocyClient({ ...options, fetch: vendor.fetch }),
  });
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient({ ...options, fetch: vendor.fetch }),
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
  return {
    ...harness,
    config,
    lookup,
    request,
    post,
    initial: batch,
    vendor,
    grocery,
    confirm: (batch: Batch) => request("/confirm", version(batch)),
    refuse: (batch: Batch, code = "grocery_batch_not_ready") =>
      denied(request("/confirm", version(batch)), 409, code),
  };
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
  await invalid(post("stock-unit", picked.body.batch, { unit }));
  const noAmount = await post("draft", picked.body.batch, {
    fields: {
      quantity_per_serving: 100,
      kcal: 120,
      stock_intent: {
        unit: { id: 2 },
        stock_unit: "kg",
        location: { id: 1 },
        product: { id: 1 },
        binding: null,
      },
    },
  });
  await invalid(post("stock-unit", noAmount.body.batch, { unit }));
  const stocked = (
    await post("draft", noAmount.body.batch, { fields: { amount: 2 } })
  ).body.batch;
  const create = { name: "box", name_plural: "boxes" };
  await invalid(post("stock-unit", stocked, { unit: { ...unit, create } }));
  await invalid(post("stock-unit", stocked, { unit, unknown: true }));
  const selection = await post("stock-unit", stocked, { unit });
  assert.equal(selection.status, 200);
  const selected = selection.body.batch;
  const snapshot = selected.lines[0];
  const target = { id: unit.id };
  const { stock_intent: intent, amount } = stocked.lines[0].draft;
  const evidence = { amount, unit: unit.name, unit_target: target };
  assert.deepEqual(snapshot.draft.stock_confirmation, evidence);
  const existingIntent = { ...intent, stock_unit: unit.name, unit: target };
  assert.deepEqual(snapshot.draft.stock_intent, existingIntent);
  assert.ok(!snapshot.blockers.includes("serving_basis_mismatch"));
  const createdTarget = { create };
  const created = await post("stock-unit", selected, { unit: createdTarget });
  const { draft, blockers } = created.body.batch.lines[0];
  const stock_unit = create.name;
  const createdIntent = { ...intent, stock_unit, unit: createdTarget };
  assert.deepEqual(draft.stock_intent, createdIntent);
  assert.deepEqual(draft.stock_confirmation, {
    amount,
    unit: create.name,
    unit_target: createdTarget,
  });
  assert.ok(!blockers.includes("stock_unit_needs_confirmation"));
  const confirmed = await post("draft", created.body.batch, {
    fields: { quantity_per_serving: 100 },
  });
  const ready = confirmed.body.batch.lines[0];
  assert.ok(!ready.blockers.includes("serving_quantity_needs_confirmation"));
  database
    .prepare("UPDATE source_foods SET serving_size = ? WHERE source = 'usda'")
    .run(50);
  const before = await request();
  const stale = before.body.batch.lines[0];
  assert.ok(stale.blockers.includes("serving_basis_mismatch"));
  await denied(
    post("stock-unit", confirmed.body.batch, { unit }),
    400,
    "serving_basis_mismatch",
  );
  assert.deepEqual(await request(), before);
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

test("grocery line routes are owner-only browser operations", async (context) => {
  const harness = await setup(context, "access");
  const { post, initial, member, app, admin, config } = harness;
  const client = await auth.mcpSession(context, harness, admin.user.id);
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const inputs = [
    ["scan", "scan_grocery_line", barcode],
    ["pick", "pick_grocery_line", { choice }],
    ["search", "search_grocery_line", {}],
    ["rename", "rename_grocery_line", { name }],
    ["food-kcal", "edit_grocery_line_food_kcal", { kcal: 95 }],
    ["label", "attach_grocery_line_label", labelValues],
    ["nutrients", "set_grocery_line_nutrients", serving],
    ["stock-unit", "confirm_grocery_line_stock_unit", { unit }],
    ["reconcile", "reconcile_grocery_line", { evidence: "closure" }],
    ["confirm", "confirm_grocery_batch", {}],
    ["run", "run_grocery_batch_line", { line: 1 }],
    [
      "recovery",
      "recover_grocery_batch_line",
      { decision: { action: "candidates" } },
    ],
  ] as const;
  const inputFor = (action: string, fields: object) => ({
    ...(["confirm", "run"].includes(action)
      ? version(initial)
      : versions(initial)),
    ...fields,
  });
  const requestFor = (action: string, fields: object) =>
    json(admin, `${path}/${action}`, inputFor(action, fields));
  for (const [action, operation, fields] of inputs) {
    const route = `${path}/${action}`;
    const input = inputFor(action, fields);
    const body = JSON.stringify(input);
    const service = await app.request(route, { headers, method: "POST", body });
    await auth.rejection(service, 403, "forbidden");
    await denied(json(member, route, input), 403, "forbidden");
    assert.ok(isPantryOperation(operation) && isGroceryOperation(operation));
    const agents = [
      ...agentOperations,
      ...agentOperationsFor("access"),
      ...agentOperationsFor("fallback"),
    ];
    assert.ok(agents.every(({ name }) => name !== operation));
  }
  const { tools } = await client.listTools();
  assert.ok(
    tools.every(({ name }) =>
      inputs.every(([, operation]) => name !== operation),
    ),
  );
  for (const [action, , fields] of inputs.slice(5, 7))
    await invalid(post(action, initial, { ...fields, unknown: true }));
  Object.assign(config, { grocy: null });
  for (const [action, , fields] of inputs)
    await denied(requestFor(action, fields), 503, "pantry_disabled");
});

const renamedName = "Renamed crisps";
const serving = { name, kcal: 120, serving_unit: "g", serving_size: 100 };
const labelValues = { ...serving, source: "Example label" };
const label = { ...labelValues, provenance: "label" };
test("a rescan cannot promote kcal entered against a drifted pick", async (context) => {
  const { post, initial, database } = await setup(context);
  const scanned = (await post("scan", initial, barcode)).body.batch;
  const [{ source, source_food_id }] = scanned.lines[0].draft.candidates;
  const pick = { choice: { source, source_food_id } };
  const picked = (await post("pick", scanned, pick)).body.batch;
  database
    .prepare(
      "UPDATE source_foods SET serving_size = 50, kcal = NULL, protein_g = 3 WHERE id = ?",
    )
    .run(source_food_id);
  const typed = (await post("draft", picked, { fields: { kcal: 120 } })).body
    .batch;
  const rescanned = (await post("scan", typed, barcode)).body.batch;
  const repicked = (await post("pick", rescanned, pick)).body.batch.lines[0];
  assert.ok(repicked.blockers.includes("missing_kcal"));
});

test("search preserves a USDA failure when the second request fails differently", async (context) => {
  const { initial, post, lookup } = await setup(context);
  const failure = (statusCode: number) =>
    ({ status: "error", reason: "http", statusCode }) as const;
  context.mock.method(lookup.usda, "search", async () => failure(429));
  context.mock.method(lookup.usda, "searchCandidates", async () =>
    failure(503),
  );
  context.mock.method(lookup.off, "searchName", async () => miss);
  const { body } = await post("search", initial);
  const { result, sources } = body.batch.lines[0].draft.lookup;
  assert.deepEqual([result, sources.usda], ["needs_label", "rate_limited"]);
});

test("rename drops search evidence, keeps the label and raw name, and refuses unsafe text", async (context) => {
  const { database, initial, post, request, lookup } = await setup(context);
  const usda = createUsdaAdapter(
    { usdaApiKey: "fixture-key" },
    {
      fetch: async () =>
        Response.json({ foods: [{ ...usdaFood, description: renamedName }] }),
    },
  );
  Object.assign(lookup.usda, usda);
  const searched = (await post("search", initial)).body.batch;
  const expectedCandidate = { ...choice, name: renamedName };
  assert.deepEqual(searched.lines[0].draft.candidates, [expectedCandidate]);
  database
    .prepare(
      "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.label', json(?), '$.raw_name', ?)",
    )
    .run(JSON.stringify(label), name);
  const before = await request();
  const refused = await post("rename", searched, { name: grocy.apiKey });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "grocery_text_refused");
  assert.deepEqual(await request(), before);
  const { body } = await post("rename", searched, { name: renamedName });
  const expected = { name: renamedName, label, raw_name: name };
  assert.deepEqual(body.batch.lines[0].draft, expected);
});

test("name search discards a late USDA candidate response before staging", async (context) => {
  const { initial, post, request, lookup } = await setup(context);
  const reply = await lookup.usda.fetchCandidate(choice.fdc_id);
  assert.equal(reply.status, "ok");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const consume = context.mock.fn(() => reply.foods);
  context.mock.method(lookup.usda, "search", async () => miss);
  context.mock.method(lookup.usda, "searchCandidates", async () => {
    entered.resolve();
    await release.promise;
    return Object.defineProperty({ ...reply }, "foods", { get: consume });
  });
  const pending = post("search", initial);
  await entered.promise;
  const renamed = await post("rename", initial, { name: renamedName });
  release.resolve();
  assert.equal((await pending).body.error.code, "grocery_batch_changed");
  assert.equal(consume.mock.callCount(), 0);
  assert.deepEqual(await request(), renamed);
});

test("a late exact OFF name match cannot populate the cache", async (context) => {
  const { initial, post, lookup, database } = await setup(context);
  const reply = await lookup.off.lookupBarcode(expanded);
  const count = database.prepare("SELECT count(*) FROM source_foods").pluck();
  const before = count.get();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  context.mock.method(lookup.off, "searchName", async () => {
    entered.resolve();
    await release.promise;
    return reply;
  });
  const pending = post("search", initial);
  await entered.promise;
  await post("rename", initial, { name: renamedName });
  release.resolve();
  await denied(pending, 409, "grocery_batch_changed");
  assert.equal(count.get(), before);
});

test("only a label-backed owned food accepts zero kcal", async (context) => {
  const { database, admin, lookup, initial, post } = await setup(context);
  const source = await addSourceFood(database, lookup, choice.fdc_id);
  database
    .prepare("UPDATE source_foods SET kcal = 120 WHERE id = ?")
    .run(source.source_food_id);
  const save = (fields: object) => {
    const body = { ...serving, ...fields, mutation_id: randomUUID() };
    return json(admin, "/api/foods", body);
  };
  const { source_food_id } = source;
  const saved = await save({ provenance: "estimated", source_food_id });
  const id = saved.body.food.id;
  const link = async (batch: Batch, food_id: number) =>
    (await post("draft", batch, { fields: { food_id, kcal: 0 } })).body.batch;
  const draft = await link(initial, id);
  const refused = await post("food-kcal", draft, { kcal: 0 });
  assert.deepEqual(
    [refused.status, refused.body.error?.code],
    [400, "unverified_zero_kcal"],
  );
  const readKcal = database.prepare("SELECT kcal FROM foods WHERE id = ?");
  assert.deepEqual(readKcal.get(id), { kcal: 120 });
  const edited = (await post("food-kcal", draft, { kcal: 95 })).body.batch;
  assert.ok(!edited.lines[0].blockers.includes("unverified_zero_kcal"));
  const labelId = (await save(label)).body.food.id;
  const labeled = await link(edited, labelId);
  assert.equal((await post("food-kcal", labeled, { kcal: 0 })).status, 200);
  assert.deepEqual(readKcal.get(labelId), { kcal: 0 });
});

const unit = { id: 1, name: "g" };

test("label and manual nutrients enforce evidence and revision before replacing food", async (context) => {
  const { initial, post, request, database } = await setup(context);
  const typed = (await post("nutrients", initial, serving)).body.batch;
  const estimated = { ...serving, provenance: "estimated" };
  assert.deepEqual(typed.lines[0].draft.manual_nutrients, estimated);
  for (const [route, fields] of [
    ["label", { ...serving, source: grocy.apiKey, kcal_low: 20 }],
    ["nutrients", { ...serving, name: grocy.apiKey, kcal: 0 }],
    ["stock-unit", { unit: { ...unit, name: grocy.apiKey } }],
  ] as const)
    await denied(post(route, typed, fields), 400, "grocery_text_refused");
  for (const fields of [serving, label])
    await invalid(post("label", typed, fields));
  await denied(
    post("nutrients", typed, { ...serving, kcal: 0 }),
    400,
    "unverified_zero_kcal",
  );
  const oldBatch = { ...typed, revision: initial.revision };
  const staleCode = "grocery_batch_changed";
  for (const stale of [oldBatch, { ...typed, lines: initial.lines }])
    await denied(post("label", stale, labelValues), 409, staleCode);
  assert.deepEqual((await request()).body.batch, typed);
  const override = { fields: { kcal: 0 } };
  const manual = (await post("draft", typed, override)).body.batch;
  assert.ok(manual.lines[0].blockers.includes("unverified_zero_kcal"));
  const updated = (await post("nutrients", manual, { ...serving, kcal: 130 }))
    .body.batch;
  assert.ok(!updated.lines[0].blockers.includes("unverified_zero_kcal"));
  const values = { ...labelValues, kcal: 0, text: "Example carton" };
  const attached = (await post("label", updated, values)).body.batch;
  values.kcal = 130;
  assert.deepEqual((await request()).body.batch, attached);
  const copied = { ...values, kcal: 0, provenance: "label" };
  assert.deepEqual(attached.lines[0].draft.label, copied);
  assert.equal(attached.lines[0].draft.manual_nutrients, undefined);
  assert.ok(!attached.lines[0].blockers.includes("unverified_zero_kcal"));
  const edited = (await post("draft", attached, override)).body.batch;
  assert.ok(edited.lines[0].blockers.includes("unverified_zero_kcal"));
  const current = (await post("label", edited, values)).body.batch;
  const changed = current.lines[0];
  const { kcal_fingerprint } = edited.lines[0].draft;
  assert.equal(changed.draft.kcal_fingerprint, kcal_fingerprint);
  assert.ok(!changed.blockers.includes("unverified_zero_kcal"));
  database.exec("UPDATE pantry_connection SET reset_required = 1");
  const reset = (route: string, fields: object) =>
    denied(post(route, current, fields), 503, "pantry_reset_required");
  for (const route of ["label", "nutrients", "stock-unit"])
    await reset(route, route === "stock-unit" ? { unit } : labelValues);
});

type Harness = Awaited<ReturnType<typeof setup>>;

const addLine = async ({ post }: Harness, batch: Batch) =>
  (
    await post("draft", batch, {
      line: null,
      line_revision: null,
      fields: { name },
    })
  ).body.batch as Batch;

const boundedLabel = { ...labelValues, kcal_low: 110, kcal_high: 120 };

async function readyLine(
  harness: Harness,
  batch: Batch,
  number: number,
  picked = false,
  fields = {},
  barcodeCode = "EXAMPLE8",
) {
  const { database, request } = harness;
  const current = batch.lines[number - 1]
    ? batch
    : await addLine(harness, batch);
  const post = async (route: string, batch: Batch, fields: object) =>
    (await request(route, { ...versions(batch, number), ...fields })).body
      .batch as Batch;
  const scanned = await post("/draft", current, {
    fields: { barcode: { code: barcodeCode, amount: 1 } },
  });
  if (picked) stageUsda(database);
  const fed = picked
    ? await post("/pick", scanned, { choice })
    : await post("/label", scanned, boundedLabel);
  return post("/draft", fed, {
    fields: {
      amount: 100,
      ...(picked ? {} : { kcal: 125 }),
      best_before_date: "never",
      quantity_per_serving: 100,
      stock_intent: {
        unit: { id: 1 },
        stock_unit: "g",
        location: { id: 1 },
        product: { create: { name } },
        binding: null,
      },
      ...fields,
    },
  });
}

const reservationIds = ({ database }: Harness) =>
  database
    .prepare("SELECT mutation_id FROM grocery_batch_request_ids")
    .pluck()
    .all();

test("the browser reads current stock targets and confirms their IDs without creating either", async (context) => {
  const harness = await setup(context);
  const { admin, database, initial, vendor, confirm } = harness;
  const unit = { id: 1, name: "g", name_plural: "g", active: 1 };
  const location = { id: 1, name: "Shelf", active: 1 };
  vendor.routes["/objects/quantity_units"] = [
    unit,
    { ...unit, id: 2, active: 0 },
  ];
  vendor.routes["/objects/locations"] = [location];
  const path = "/api/pantry/stock-targets/1";
  const { status, body } = await json(admin, path);
  assert.equal(status, 200);
  assert.deepEqual(body, {
    generation: 1,
    units: [{ id: 1, name: "g" }],
    locations: [{ id: 1, name: "Shelf" }],
  });
  const [pickedUnit] = body.units;
  const [pickedLocation] = body.locations;
  assert.ok(pickedUnit && pickedLocation);
  const ready = await readyLine(harness, initial, 1, false, {
    stock_intent: {
      unit: { id: pickedUnit.id },
      stock_unit: pickedUnit.name,
      location: { id: pickedLocation.id },
      product: { create: { name } },
      binding: null,
    },
  });
  assert.equal((await confirm(ready)).status, 200);
  assert.ok(vendor.methods.every((method) => method === "GET"));
  const held = vendor.hold("/objects/locations");
  const reading = json(admin, path);
  assert.equal(await Promise.race([held.reached, reading]), undefined);
  database.exec("UPDATE pantry_connection SET generation = 2");
  held.release();
  await denied(reading, 409, "pantry_generation_changed");
  const calls = vendor.calls.length;
  await denied(json(admin, path), 409, "pantry_generation_changed");
  assert.equal(vendor.calls.length, calls);
});

test("confirm freezes all eligible drafts atomically", async (context) => {
  const harness = await setup(context);
  const { database, initial, vendor, confirm, refuse } = harness;
  const first = await readyLine(harness, initial, 1);
  const blocked = await addLine(harness, first);
  await refuse(blocked);
  assert.deepEqual(reservationIds(harness), []);
  const ready = await readyLine(harness, blocked, 2);
  for (const stale of [first, { ...ready, id: ready.id + 1 }])
    await refuse(stale, "grocery_batch_changed");
  const unitPath = "/objects/quantity_units/1";
  const liveUnit = vendor.routes[unitPath];
  vendor.routes[unitPath] = new Response(null, { status: 404 });
  await refuse(ready, "unit_missing");
  vendor.routes[unitPath] = liveUnit;
  database.exec("UPDATE pantry_connection SET reset_required = 1");
  await refuse(ready);
  database.exec("UPDATE pantry_connection SET reset_required = 0");
  const setAmount = database.prepare(
    "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.amount', ?) WHERE number = 2",
  );
  for (const [amount, code] of [
    [null, "grocery_batch_not_ready"],
    [50, "grocery_snapshot_stale"],
  ] as const) {
    const held = vendor.hold("/objects/products");
    const confirming = confirm(ready);
    const early = await Promise.race([held.reached, confirming]);
    assert.equal(early, undefined, JSON.stringify(early));
    setAmount.run(amount);
    held.release();
    await denied(confirming, 409, code);
    assert.deepEqual(reservationIds(harness), []);
    setAmount.run(100);
  }
  const third = await readyLine(harness, ready, 3);
  const readStart = vendor.methods.length;
  const { body, status } = await confirm(third);
  assert.deepEqual([status, body.batch?.revision], [200, third.revision + 1]);
  const plans = database
    .prepare(`
    SELECT state, revision, plan = confirmed_plan AS frozen,
           json_extract(plan, '$.food.create.kcal') AS kcal,
           json_type(plan, '$.food.create.kcal_low') AS low,
           json_type(plan, '$.food.create.kcal_high') AS high, predecessors
    FROM grocery_batch_lines ORDER BY number
  `)
    .all();
  assert.deepEqual(
    plans,
    third.lines.map((line, index) => ({
      state: "ready",
      revision: line.revision + 1,
      frozen: 1,
      kcal: 125,
      low: "null",
      high: "null",
      predecessors: index ? "[1]" : "[]",
    })),
  );
  assert.equal(reservationIds(harness).length, 3);
  assert.deepEqual([...new Set(vendor.methods.slice(readStart))], ["GET"]);
  await refuse(body.batch);
});

test("confirm rejects a revision change with identical plans", async (context) => {
  const harness = await setup(context);
  const { confirm, initial, post, vendor } = harness;
  const ready = await readyLine(harness, initial, 1);
  const held = vendor.hold("/objects/products");
  const confirming = confirm(ready);
  assert.equal(await Promise.race([held.reached, confirming]), undefined);
  try {
    const added = await addLine(harness, ready);
    const removed = await post("remove", added, versions(added, 2));
    assert.equal(removed.status, 200);
    assert.equal(removed.body.batch.revision, ready.revision + 2);
  } finally {
    held.release();
  }
  await denied(confirming, 409, "grocery_batch_changed");
  assert.deepEqual(reservationIds(harness), []);
});

test("confirm links to a ready predecessor and refuses held or backward links", async (context) => {
  const harness = await setup(context);
  const { request, confirm, refuse, initial, database, admin } = harness;
  const frozen = await confirm(await readyLine(harness, initial, 1));
  const next = await readyLine(harness, frozen.body.batch, 2);
  const setHold = database.prepare(
    "UPDATE grocery_batch_lines SET restore_hold = ? WHERE number = 1",
  );
  setHold.run(1);
  await refuse(next);
  setHold.run(0);
  await confirm(next);
  const links = database.prepare(
    "SELECT predecessors FROM grocery_batch_lines",
  );
  assert.deepEqual(links.pluck().all(), ["[]", "[1]"]);
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'executing' WHERE number = 1",
  );
  const third = await readyLine(harness, (await request()).body.batch, 3);
  assert.equal((await confirm(third)).status, 200);
  assert.deepEqual(links.pluck().all(), ["[]", "[1]", "[1]"]);
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'draft' WHERE number = 1",
  );
  await refuse((await request()).body.batch);
  const [mutationId] = reservationIds(harness);
  assert.match(String(mutationId), runnerIdPattern);
  const planRow = database.prepare(
    "SELECT plan FROM grocery_batch_lines WHERE number = 1",
  );
  const plan = JSON.parse(String(planRow.pluck().get()));
  const decision = {
    mutation_id: randomUUID(),
    request_mutation_id: mutationId,
  };
  const proof = { number: 1, restore_nonce: plan.restore_nonce, object_id: 1 };
  const inputs = {
    "": { mutation_id: mutationId, plan },
    "/adopt": { ...decision, ...proof },
    "/abandon": decision,
  };
  for (const [suffix, body] of Object.entries(inputs))
    await invalid(json(admin, `/api/pantry/groceries${suffix}`, body));
});

test("confirm keeps a configured secret out of Grocy reads", async (context) => {
  const harness = await setup(context);
  const { confirm, initial, vendor, config } = harness;
  const ready = await readyLine(harness, initial, 1);
  config.usdaApiKey = name;
  await confirm(ready);
  assert.ok(!vendor.calls.includes("/objects/products"));
});

test("confirm keeps verified USDA provenance", async (context) => {
  const harness = await setup(context, "fallback", product, {
    ...usdaFood,
    foodNutrients: [{ nutrientId: 1008, value: 120, unitName: "KCAL" }],
  });
  const { confirm, initial, database } = harness;
  const ready = await readyLine(harness, initial, 1, true);
  assert.equal((await confirm(ready)).status, 200);
  const plan = database.prepare("SELECT plan FROM grocery_batch_lines");
  assert.equal(
    JSON.parse(String(plan.pluck().get())).food.create.provenance,
    "label",
  );
});

test("confirm rolls back earlier writes on reservation collision", async (context) => {
  const harness = await setup(context);
  const { request, confirm, initial, database, admin } = harness;
  const first = await readyLine(harness, initial, 1);
  const ready = await readyLine(harness, first, 2);
  database.exec(`
    CREATE TEMP TRIGGER skip_second_freeze BEFORE UPDATE ON grocery_batch_lines
    WHEN NEW.number = 2 BEGIN SELECT RAISE(IGNORE); END;
  `);
  await harness.refuse(ready);
  assert.deepEqual(reservationIds(harness), []);
  database.exec("DROP TRIGGER skip_second_freeze");
  const collision = newRunnerId();
  const reserve = database.prepare(`
    INSERT INTO grocery_batch_request_ids (user_id, batch_id, line_number, mutation_id)
    VALUES (?, ?, 2, ?)
  `);
  reserve.run(admin.user.id, ready.id, collision);
  assert.equal((await confirm(ready)).status, 500);
  assert.deepEqual((await request()).body.batch, ready);
  assert.deepEqual(reservationIds(harness), [collision]);
});

function stockVendor({ vendor }: Harness, other?: string) {
  const adds: number[] = [];
  const product = {
    id: 7,
    name,
    active: 1,
    location_id: 1,
    qu_id_stock: 1,
    qu_id_purchase: 1,
    qu_id_consume: 1,
    qu_id_price: 1,
    default_best_before_days: -1,
    enable_tare_weight_handling: 0,
    min_stock_amount: 0,
  };
  vendor.routes["/objects/stock_log"] = [];
  vendor.routes["/objects/products/7"] = product;
  vendor.routes["/objects/products"] = (request: {
    body?: { name: string };
  }) =>
    request.body
      ? { created_object_id: request.body.name === other ? 8 : 7 }
      : [];
  if (other)
    vendor.routes["/objects/products/8"] = { ...product, id: 8, name: other };
  vendor.routes["/objects/product_barcodes"] = ({ body }: { body: object }) => {
    if (!body) return [];
    vendor.routes["/objects/product_barcodes"] = [{ ...body, id: 8 }];
    return { created_object_id: 8 };
  };
  vendor.routes["/stock/products/:id/add"] = (request: {
    body: object;
    id: string;
  }) => [
    {
      ...request.body,
      product_id: Number(request.id),
      id: adds.push(Number(request.id)),
      transaction_id: String(adds.length),
      undone: 0,
    },
  ];
  return { adds, product };
}

function ok(response: Awaited<ReturnType<typeof json>>) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.batch;
}
const currentBatch = async (harness: Harness) =>
  (await harness.request()).body.batch;
const createFood = async ({ admin }: Harness) =>
  (
    await json(admin, "/api/foods", {
      ...serving,
      provenance: "estimated",
      mutation_id: randomUUID(),
    })
  ).body.food.id;

function heartbeat(context: TestContext) {
  const scheduled = Promise.withResolvers<() => void>();
  const interval = (tick: () => void, delay: number) => {
    assert.equal(delay, leaseMilliseconds / 3);
    scheduled.resolve(tick);
    return { unref() {} };
  };
  context.mock.method(globalThis, "setInterval", interval);
  return {
    tick: scheduled.promise,
    clear: context.mock.method(globalThis, "clearInterval"),
  };
}

const existingStock = {
  unit: { id: 1 },
  stock_unit: "g",
  location: { id: 1 },
  product: { id: 7 },
  binding: null,
};
const foodDraft = {
  amount: 100,
  quantity_per_serving: 100,
  best_before_date: "never",
};
const barcodeRow = {
  id: 8,
  product_id: 7,
  barcode: "EXAMPLE8",
  qu_id: 1,
  amount: 1,
};
const posts = ({ vendor }: Harness) =>
  vendor.methods.filter((method) => method === "POST").length;
const run = (harness: Harness, batch: Batch, line = 1) =>
  harness.request("/run", { ...version(batch), line });
const scalar = ({ database }: Harness, sql: string) =>
  database.prepare(sql).pluck().get();
const refuseRun = (harness: Harness, batch: Batch, code: string, line = 1) =>
  denied(run(harness, batch, line), 409, code);
const frozenBatch = async (harness: Harness, lines: number) => {
  let batch = harness.initial;
  for (let number = 1; number <= lines; number++)
    batch = await readyLine(harness, batch, number);
  return ok(await harness.confirm(batch)) as Batch;
};

test("runner sends one line and refuses concurrent and repeated runs", async (context) => {
  const harness = await setup(context);
  const { adds } = stockVendor(harness);
  const { grocery, database, admin } = harness;
  await refuseRun(harness, harness.initial, "grocery_line_locked");
  const batch = await frozenBatch(harness, 2);
  await refuseRun(harness, { ...batch, revision: 0 }, "grocery_batch_changed");
  await refuseRun(harness, batch, "grocery_line_locked", 40);
  const mutex = context.mock.method(grocery, "executeInFlight", () => true);
  await refuseRun(harness, batch, "grocery_batch_busy");
  mutex.mock.restore();
  const lease = acquireGroceryBatchLease(
    database,
    admin.user.id,
    batch.id,
    clock.now().getTime(),
  );
  assert.ok(lease);
  await refuseRun(harness, batch, "grocery_batch_busy");
  releaseGroceryBatchLease(database, lease);
  const { tick, clear } = heartbeat(context);
  const hold = harness.vendor.hold("/objects/products");
  const pending = run(harness, batch);
  assert.equal(await Promise.race([hold.reached, pending]), undefined);
  try {
    const expiration = "SELECT expires_at FROM grocery_batch_leases";
    const before = scalar(harness, expiration);
    harness.setNow(new Date(clock.now().getTime() + 1_000).toISOString());
    const transient = context.mock.method(database, "prepare", () => {
      throw new Error("transient renew");
    });
    const renew = await tick;
    renew();
    transient.mock.restore();
    assert.equal(clear.mock.callCount(), 0, "heartbeat survives thrown renew");
    renew();
    assert.ok(Number(scalar(harness, expiration)) > Number(before));
    assert.equal(clear.mock.callCount(), 0);
  } finally {
    hold.release();
  }
  const active = ok(await pending);
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(scalar(harness, "SELECT count(*) FROM grocery_batch_leases"), 0);
  const states = active.lines.map(({ state }: { state: string }) => state);
  assert.deepEqual(states, ["finished", "ready"]);
  assert.equal(active.revision, batch.revision + 2);
  await refuseRun(harness, active, "grocery_line_locked");
  assert.deepEqual(adds, [7]);
});

test("runner substitutes recorded predecessor IDs and refuses other drift", async (context) => {
  for (const scenario of ["ordered", "out of order", "quantity drift"]) {
    const harness = await setup(context);
    const { adds } = stockVendor(harness);
    let batch = await frozenBatch(harness, scenario === "out of order" ? 4 : 2);
    await refuseRun(harness, batch, "grocery_line_waiting", 2);
    batch = ok(await run(harness, batch));
    if (scenario === "quantity drift") {
      const quantity = "SELECT quantity_per_serving FROM pantry_bindings";
      assert.equal(scalar(harness, quantity), 100);
      const fields = {
        ...foodDraft,
        food_id: scalar(harness, "SELECT food_id FROM grocery_requests"),
        quantity_per_serving: 200,
        stock_intent: {
          ...existingStock,
          binding: scalar(harness, "SELECT change_token FROM pantry_bindings"),
        },
      };
      const draft = await harness.request("/draft", {
        ...version(batch),
        line: null,
        line_revision: null,
        fields,
      });
      batch = ok(
        await run(harness, ok(await harness.confirm(draft.body.batch)), 3),
      );
      await refuseRun(harness, batch, "grocery_plan_changed", 2);
      assert.equal(scalar(harness, quantity), 200);
      assert.deepEqual(adds, [7, 7]);
      continue;
    }
    if (scenario === "ordered") {
      const route = "/objects/product_barcodes";
      harness.vendor.routes[route] = [];
      batch = ok(await harness.confirm(await readyLine(harness, batch, 3)));
      harness.vendor.routes[route] = [barcodeRow];
    }
    if (scenario === "out of order") batch = ok(await run(harness, batch, 4));
    batch = ok(await run(harness, batch, 2));
    assert.equal(ok(await run(harness, batch, 3)), null);
    const sources =
      "SELECT group_concat(value ->> 'predecessor_line') FROM grocery_batch_lines, json_each(substitutions) WHERE number = 3 AND value ->> 'field' IN ('food', 'binding_seen')";
    assert.equal(scalar(harness, sources), "2,2");
    assert.deepEqual(adds, Array(scenario === "out of order" ? 4 : 3).fill(7));
  }
});

test("runner refuses a changed live stock unit and can retry the unsent request", async (context) => {
  const harness = await setup(context);
  const { adds, product } = stockVendor(harness);
  const foodId = await createFood(harness);
  const fields = { ...foodDraft, food_id: foodId, stock_intent: existingStock };
  const draft = await harness.post("draft", harness.initial, { fields });
  let batch = ok(await harness.confirm(draft.body.batch));
  const route = "/objects/products/7";
  harness.vendor.routes[route] = Response.json({}, { status: 500 });
  await denied(run(harness, batch), 503, "pantry_read_failed");
  harness.vendor.routes[route] = product;
  batch = await currentBatch(harness);
  assert.equal(batch.lines[0].state, "executing");
  const hold = harness.vendor.hold(route);
  const reading = run(harness, batch);
  assert.equal(await Promise.race([hold.reached, reading]), undefined);
  const edit = (kcal: number) =>
    json(harness.admin, `/api/foods/${foodId}`, { kcal }, "PATCH");
  try {
    assert.equal((await edit(130)).status, 200);
  } finally {
    hold.release();
  }
  await denied(reading, 409, "grocery_plan_changed");
  assert.equal(scalar(harness, "SELECT count(*) FROM grocery_requests"), 0);
  assert.equal((await edit(serving.kcal)).status, 200);
  product.qu_id_stock = 2;
  await refuseRun(
    harness,
    await currentBatch(harness),
    "grocery_product_changed",
  );
  assert.deepEqual(adds, []);
  const active = await currentBatch(harness);
  assert.equal(scalar(harness, "SELECT state FROM grocery_requests"), "open");
  product.qu_id_stock = 1;
  assert.equal(ok(await run(harness, active)), null);
  assert.deepEqual(adds, [7]);
});

test("runner refuses a held line before execute", async (context) => {
  const harness = await setup(context);
  const batch = await frozenBatch(harness, 1);
  const execute = context.mock.method(harness.grocery, "execute");
  harness.database.exec("UPDATE grocery_batch_lines SET restore_hold = 1");
  await refuseRun(harness, batch, "grocery_line_locked");
  harness.database.exec("UPDATE grocery_batch_lines SET restore_hold = 0");
  harness.database.exec(
    "UPDATE grocery_restore_nonce SET nonce = lower(hex(randomblob(16)))",
  );
  await refuseRun(harness, batch, "grocery_line_locked");
  assert.equal(execute.mock.callCount(), 0);
});

test("unknown grocery stops never finish the line", async (context) => {
  const harness = await setup(context);
  await frozenBatch(harness, 1);
  for (const [stopped, code, mode] of [
    ["future_stop", "unknown_stop", "return"],
    ["grocy_unsupported_version", "grocy_unsupported_version", "return"],
    ["timeout", "timeout", "return"],
    ["unsupported_version", "unsupported_version", "return"],
    ["response_withheld", "response_withheld", "return"],
    [null, "grocery_line_locked", "return"],
    ["future_stop", "grocery_batch_reserved", "lose fence"],
    ["future_stop", "unknown_stop", "throw"],
  ] as const) {
    const mock = context.mock.method(harness.grocery, "execute", async () => {
      if (mode === "lose fence")
        harness.database.exec("DELETE FROM grocery_batch_leases");
      if (mode === "throw") throw new OperationError(409, stopped ?? "");
      return { request: { stopped } };
    });
    const { status, body } = await run(harness, await currentBatch(harness));
    const error =
      code === "unknown_stop" ? { code, issues: [stopped] } : { code };
    assert.deepEqual([status, body.error], [409, error], mode);
    mock.mock.restore();
  }
  const current = await currentBatch(harness);
  await harness.refuse(
    await readyLine(harness, current, 2, false, { quantity_per_serving: 10 }),
  );
});

test("the grocery service refuses unfenced access to the runner's request", async (context) => {
  const harness = await setup(context);
  const { adds } = stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  const { grocery, database, admin } = harness;
  const { tick, clear } = heartbeat(context);
  const hold = harness.vendor.hold("/stock/products/7/add");
  const pending = run(harness, batch);
  assert.equal(await Promise.race([hold.reached, pending]), undefined);
  database.exec("DELETE FROM grocery_batch_leases");
  (await tick)();
  try {
    assert.equal(clear.mock.callCount(), 1, "false renew clears heartbeat");
  } finally {
    hold.release();
  }
  await denied(pending, 409, "grocery_batch_reserved");
  assert.equal(clear.mock.callCount(), 2, "finally clears heartbeat");
  await refuseRun(harness, await currentBatch(harness), "grocery_line_locked");
  const [reserved] = reservationIds(harness).map(String);
  const actor = admin.user.id;
  const saved = readGrocery(database, actor, reserved ?? "");
  assert.ok(saved);
  assert.equal(saved.request.state, "binding_pending");
  assert.equal(saved.steps.at(-1)?.state, "confirmed");
  assert.equal(scalar(harness, "SELECT count(*) FROM pantry_bindings"), 0);
  assert.deepEqual(adds, [7]);
  const request_mutation_id = saved.request.mutation_id;
  const plan = groceryPlan.parse(JSON.parse(saved.request.plan));
  const decision = { mutation_id: randomUUID(), request_mutation_id };
  const refused = { code: "grocery_reserved" };
  await assert.rejects(
    grocery.execute(actor, { mutation_id: request_mutation_id, plan }),
    refused,
  );
  await assert.rejects(
    grocery.adopt(actor, {
      ...decision,
      number: 1,
      object_id: 7,
      restore_nonce: plan.restore_nonce,
    }),
    refused,
  );
  assert.throws(() => grocery.abandon(actor, decision), refused);
  const stalled = await currentBatch(harness);
  const recovery = (action: string, fields = {}) =>
    harness.post("recovery", stalled, { decision: { action, ...fields } });
  assert.deepEqual((await recovery("candidates")).body.recovery.actions, [
    "retry_binding",
    "abandon",
  ]);
  database
    .prepare(
      "INSERT INTO pantry_bindings VALUES (?, 1, 'food', ?, 7, 1, 100, 'valid', ?)",
    )
    .run(actor, saved.request.food_id, randomUUID());
  await denied(recovery("retry_binding"), 409, "grocery_binding_changed");
  await denied(
    recovery("redraft", { mutation_id: randomUUID() }),
    409,
    "grocery_line_locked",
  );
  const abandoned = await recovery("abandon", { mutation_id: randomUUID() });
  assert.equal(ok(abandoned).lines[0].state, "finished");
  assert.equal(abandoned.body.recovery.outcome, "purchased_unbound");
  assert.equal(
    scalar(harness, "SELECT retired FROM grocery_batch_request_ids"),
    0,
  );
  assert.deepEqual(adds, [7]);
});

test("retry linked successor after its barcode or stock unit changes", async (context) => {
  const harness = await setup(context);
  const { adds, product } = stockVendor(harness);
  const batch = await frozenBatch(harness, 2);
  ok(await run(harness, batch));
  const retry = async (code: string) =>
    refuseRun(harness, await currentBatch(harness), code, 2);
  product.qu_id_stock = 2;
  await retry("grocery_plan_changed");
  product.qu_id_stock = 1;
  const log = "/objects/stock_log";
  harness.vendor.routes[log] = Response.json({}, { status: 500 });
  await retry("pantry_read_failed");
  harness.vendor.routes[log] = [];
  const barcodes = "/objects/product_barcodes";
  harness.vendor.routes[barcodes] = [{ ...barcodeRow, amount: 2 }];
  await retry("grocery_plan_changed");
  harness.vendor.routes[barcodes] = [barcodeRow];
  const foodId = scalar(harness, "SELECT max(food_id) FROM grocery_requests");
  assert.equal(
    (await json(harness.admin, `/api/foods/${foodId}`, { kcal: 130 }, "PATCH"))
      .status,
    200,
  );
  harness.vendor.routes[log] = Response.json({}, { status: 500 });
  await retry("grocery_plan_changed");
  assert.deepEqual(adds, [7]);
});

test("substitution guards reject drift before sending", async (context) => {
  const harness = await setup(context);
  const { database, vendor, grocery } = harness;
  const { adds, product } = stockVendor(harness);
  const quantity = { id: 1, name: "Gram", name_plural: "Grams", active: 1 };
  const shelf = { id: 1, name: "Shelf", active: 1 };
  for (const [entity, record] of [
    ["quantity_units", quantity],
    ["locations", shelf],
  ] as const) {
    vendor.routes[`/objects/${entity}`] = ({ body }: { body: unknown }) =>
      body ? { created_object_id: 1 } : [];
    vendor.routes[`/objects/${entity}/1`] = record;
  }
  const fields = {
    stock_intent: {
      unit: {
        create: { name: quantity.name, name_plural: quantity.name_plural },
      },
      stock_unit: "g",
      location: { create: { name: shelf.name } },
      product: { create: { name } },
      binding: null,
    },
  };
  let draft = harness.initial;
  for (const line of [1, 2])
    draft = await readyLine(harness, draft, line, false, fields);
  const frozen = ok(await harness.confirm(draft));
  const executeLine = grocery.execute;
  const trustedBarcodeFormat = "ean_13";
  const withFormat: typeof executeLine = (actor, request, options, fence) =>
    executeLine(actor, request, { ...options, trustedBarcodeFormat }, fence);
  const format = context.mock.method(grocery, "execute", withFormat);
  let current = ok(await run(harness, frozen));
  format.mock.restore();
  const selectPlan =
    "SELECT confirmed_plan FROM grocery_batch_lines WHERE number = 2";
  const originalPlan = String(scalar(harness, selectPlan));
  const patchPlan = database.prepare(
    "UPDATE grocery_batch_lines SET confirmed_plan = :plan, plan = :plan WHERE number = 2",
  );
  const corrupt = { ...JSON.parse(originalPlan), food_seen: "0".repeat(64) };
  patchPlan.run({ plan: JSON.stringify(corrupt) });
  await refuseRun(harness, current, "grocery_plan_changed", 2);
  patchPlan.run({ plan: originalPlan });
  const token = scalar(harness, "SELECT change_token FROM pantry_bindings");
  for (const [field, changed, original] of [
    ["status", "unit_mismatch", "valid"],
    ["product_id", 8, 7],
    ["stock_unit_id", 2, 1],
    ["change_token", randomUUID(), token],
  ] as const) {
    const update = database.prepare(`UPDATE pantry_bindings SET ${field} = ?`);
    update.run(changed);
    await refuseRun(harness, current, "grocery_plan_changed", 2);
    update.run(original);
  }
  for (const [target, field, value] of [
    [quantity, "name", "Changed"],
    [quantity, "name_plural", "Changed"],
    [shelf, "name", "Changed"],
    [product, "name", "Changed"],
    [product, "location_id", 2],
  ] as const) {
    const row = target as Record<string, unknown>;
    const previous = row[field];
    row[field] = value;
    await refuseRun(harness, current, "grocery_plan_changed", 2);
    row[field] = previous;
    current = await currentBatch(harness);
  }
  ok(await run(harness, current, 2));
  assert.deepEqual(adds, [7, 7]);
});

test("retry refuses a confirmed step or pending step with a reason", async (context) => {
  for (const stop of ["pantry_read_failed", "invalid_input"]) {
    const harness = await setup(context);
    const { vendor } = harness;
    stockVendor(harness);
    const stockLog = "/objects/stock_log";
    if (stop === "invalid_input")
      vendor.routes["/objects/product_barcodes"] = [barcodeRow];
    const draft = await readyLine(
      harness,
      harness.initial,
      1,
      false,
      stop === "invalid_input" ? { stock_intent: existingStock } : {},
    );
    const batch = ok(await harness.confirm(draft));
    if (stop === "invalid_input")
      harness.config.usdaApiKey = "transaction_type";
    else vendor.routes[stockLog] = Response.json({}, { status: 500 });
    await refuseRun(harness, batch, stop);
    harness.config.usdaApiKey = undefined;
    vendor.routes[stockLog] = [];
    const writes = posts(harness);
    const current = await currentBatch(harness);
    await refuseRun(harness, current, "grocery_line_locked");
    assert.equal(posts(harness), writes, stop);
  }
});

test("settlement refuses a line when its finish write is skipped", async (context) => {
  const harness = await setup(context);
  stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  harness.database.exec(
    "CREATE TRIGGER skip_finish BEFORE UPDATE OF state ON grocery_batch_lines WHEN NEW.state = 'finished' BEGIN SELECT RAISE(IGNORE); END",
  );
  await refuseRun(harness, batch, "grocery_line_locked");
  assert.equal(
    scalar(harness, "SELECT state FROM grocery_requests"),
    "completed",
  );
  harness.database.exec("DROP TRIGGER skip_finish");
  await refuseRun(harness, await currentBatch(harness), "grocery_line_locked");
});

test("linked successors keep distinct food and barcode intent", async (context) => {
  const harness = await setup(context);
  const { vendor } = harness;
  const other = "Example separate product";
  stockVendor(harness, other);
  const fields = (productName: string, kcal: number) => ({
    kcal,
    stock_intent: {
      unit: { create: { name: "Gram", name_plural: "Grams" } },
      stock_unit: "g",
      location: { id: 1 },
      product: { create: { name: productName } },
      binding: null,
    },
  });
  vendor.routes["/objects/quantity_units"] = ({ body }: { body: unknown }) =>
    body ? { created_object_id: 1 } : [];
  const gram = { id: 1, name: "Gram", name_plural: "Grams", active: 1 };
  vendor.routes["/objects/quantity_units/1"] = gram;
  let barcodeId = 8;
  vendor.routes["/objects/product_barcodes"] = ({ body }: { body: unknown }) =>
    body ? { created_object_id: barcodeId++ } : [];
  let draft = harness.initial;
  for (const [line, productName, kcal] of [
    [1, other, 125],
    [2, name, 125],
    [3, name, 126],
  ] as const)
    draft = await readyLine(
      harness,
      draft,
      line,
      false,
      fields(productName, kcal),
      `EXAMPLE${line}`,
    );
  let batch = ok(await harness.confirm(draft));
  for (const line of [1, 2, 3]) batch = ok(await run(harness, batch, line));
  assert.equal(scalar(harness, "SELECT count(*) FROM pantry_bindings"), 3);
  const steps =
    "SELECT count(*) FROM grocery_steps WHERE kind = 'barcode' AND state = 'confirmed'";
  assert.equal(scalar(harness, steps), 3);
});

test("unit drift blocks before provisioning a location or a barcode", async (context) => {
  for (const [scenario, stock] of [
    [
      "create unit",
      { unit: { create: { name: "Gram", name_plural: "Grams" } } },
    ],
    ["create location", { location: { create: { name: "Cupboard" } } }],
    ["add barcode", {}],
  ] as const) {
    const harness = await setup(context);
    const { product } = stockVendor(harness);
    harness.vendor.routes["/objects/locations"] = [];
    harness.vendor.routes["/objects/quantity_units"] = [];
    const fields = {
      ...foodDraft,
      food_id: await createFood(harness),
      barcode:
        scenario === "add barcode" ? { code: "UNLINKED", amount: 1 } : null,
      stock_intent: { ...existingStock, ...stock },
    };
    const draft = ok(await harness.post("draft", harness.initial, { fields }));
    const confirmation = harness.confirm(draft);
    if (scenario === "create unit") {
      await denied(confirmation, 409, "unit_mismatch");
      continue;
    }
    const frozen = ok(await confirmation);
    product.qu_id_stock = 2;
    const selectPlan = "SELECT confirmed_plan FROM grocery_batch_lines";
    const plan = JSON.parse(String(scalar(harness, selectPlan)));
    const input = { ...plan, location: existingStock.location, barcode: null };
    const { grocery, admin } = harness;
    const { issues } = await grocery.propose(admin.user.id, input);
    assert.equal(issues[0]?.code, "unit_mismatch");
    await refuseRun(harness, frozen, "grocery_plan_changed");
    assert.equal(scalar(harness, "SELECT count(*) FROM grocery_requests"), 0);
    assert.ok(!harness.vendor.methods.includes("POST"));
  }
});

test("grocery recovery candidates require a matching object", async (context) => {
  const harness = await setup(context);
  const { product, adds } = stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  let created = false;
  harness.vendor.routes["/objects/products"] = ({
    body,
  }: {
    body: unknown;
  }) => {
    if (!body) return created ? [product] : [];
    created = true;
    return Response.json({}, { status: 500 });
  };
  await refuseRun(harness, batch, "http");
  const stalled = await currentBatch(harness);
  const candidates = () =>
    harness.post("recovery", stalled, {
      decision: { action: "candidates" },
    });
  product.location_id = 2;
  assert.deepEqual(
    (await candidates()).body.recovery.candidates.object_ids,
    [],
  );
  product.location_id = 1;
  assert.deepEqual(
    (await candidates()).body.recovery.candidates.object_ids,
    [7],
  );
  const adopted = await harness.post("recovery", stalled, {
    decision: {
      action: "adopt",
      number: 1,
      object_id: 7,
      mutation_id: randomUUID(),
    },
  });
  ok(adopted);
  assert.deepEqual(adds, []);
  const redrafted = await harness.post("recovery", adopted.body.batch, {
    decision: { action: "redraft", mutation_id: randomUUID() },
  });
  const line = ok(redrafted).lines[0];
  assert.equal(line.provenance.stock_add, "unclaimed");
  assert.deepEqual(line.draft.stock_intent.product, { id: 7 });
  assert.equal(
    scalar(harness, "SELECT retired FROM grocery_batch_request_ids"),
    1,
  );
  const reconfirmed = ok(await harness.confirm(redrafted.body.batch));
  ok(await run(harness, reconfirmed));
  assert.equal(scalar(harness, "SELECT count(*) FROM foods"), 1);
  assert.deepEqual(adds, [7]);
});

test("run resumes an executing line after adopting a Grocy object", async (context) => {
  const harness = await setup(context);
  const { adds } = stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  harness.vendor.routes["/objects/products"] = ({ body }: { body: unknown }) =>
    body ? Response.json({}, { status: 500 }) : [];
  await refuseRun(harness, batch, "http");
  const adopted = ok(
    await harness.post("recovery", await currentBatch(harness), {
      decision: {
        action: "adopt",
        number: 1,
        object_id: 7,
        mutation_id: randomUUID(),
      },
    }),
  );
  ok(await run(harness, adopted));
  assert.deepEqual(adds, [7]);
  assert.equal(
    scalar(harness, "SELECT state FROM grocery_batch_lines"),
    "finished",
  );
});

const requestRecovery = (
  harness: Harness,
  batch: Batch,
  decision: object,
  line = 1,
) => harness.request("/recovery", { ...versions(batch, line), decision });

for (const scenario of ["dependent line", "uncertain object"] as const) {
  test(`recovery redraft refuses ${scenario === "dependent line" ? "a" : "an"} ${scenario}`, async (context) => {
    const harness = await setup(context);
    const { product } = stockVendor(harness);
    const batch = await frozenBatch(
      harness,
      scenario === "dependent line" ? 2 : 1,
    );
    let created = false;
    harness.vendor.routes["/objects/products"] = ({
      body,
    }: {
      body: unknown;
    }) => {
      if (!body) return created ? [product] : [];
      created = true;
      return Response.json({}, { status: 500 });
    };
    await refuseRun(harness, batch, "http");
    let stalled = await currentBatch(harness);
    if (scenario === "dependent line")
      stalled = ok(
        await requestRecovery(harness, stalled, {
          action: "adopt",
          number: 1,
          object_id: 7,
          mutation_id: randomUUID(),
        }),
      );
    const result = await requestRecovery(harness, stalled, {
      action: "redraft",
      mutation_id: randomUUID(),
    });
    assert.deepEqual(
      [result.status, result.body.error?.code],
      [409, "grocery_line_locked"],
    );
    const available = await requestRecovery(harness, stalled, {
      action: "candidates",
    });
    assert.ok(!available.body.recovery.actions.includes("redraft"));
    assert.equal(
      scalar(harness, "SELECT sum(retired) FROM grocery_batch_request_ids"),
      0,
    );
  });
}

const stockLog = "/objects/stock_log";
const addPath = "/stock/products/:id/add";
const stockMarker = (harness: Harness) =>
  String(
    scalar(
      harness,
      "SELECT stock_marker FROM grocery_steps WHERE kind = 'stock_add'",
    ),
  );
const stockState = (harness: Harness) =>
  scalar(harness, "SELECT state FROM grocery_steps WHERE kind = 'stock_add'");
const abandon = (harness: Harness, batch: Batch) =>
  requestRecovery(harness, batch, {
    action: "abandon",
    mutation_id: randomUUID(),
  });

async function uncertainPurchase(harness: Harness) {
  stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  harness.vendor.routes[addPath] = Response.json({}, { status: 500 });
  await refuseRun(harness, batch, "http");
  return currentBatch(harness);
}

function purchaseReceipt(harness: Harness, note = stockMarker(harness)) {
  harness.vendor.routes[stockLog] = ({
    search,
  }: {
    search: URLSearchParams;
  }) => {
    assert.deepEqual(search.getAll("query[]"), [
      `note=${note}`,
      "transaction_type=purchase",
      "undone=0",
    ]);
    return [
      {
        id: 1,
        product_id: 7,
        transaction_id: "markedPurchase",
        transaction_type: "purchase",
        note,
        undone: 0,
      },
    ];
  };
  return {
    action: "adopt",
    number: 3,
    transaction_id: "markedPurchase",
    mutation_id: randomUUID(),
  } as const;
}

test("stock add sends the marker already committed on the step", async (context) => {
  const harness = await setup(context);
  stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  let sentMarker: string | undefined;
  harness.vendor.routes[addPath] = ({ body }: { body: { note?: string } }) => {
    assert.equal(harness.database.inTransaction, false);
    assert.equal(stockState(harness), "sending");
    sentMarker = body.note;
    assert.equal(sentMarker, stockMarker(harness));
    return Response.json({}, { status: 500 });
  };
  await refuseRun(harness, batch, "http");
  assert.match(sentMarker ?? "", /^tare-[a-f0-9-]{36}$/);
});

test("recovery adopts only the transaction with the persisted marker", async (context) => {
  const harness = await setup(context);
  const batch = await uncertainPurchase(harness);
  const decision = purchaseReceipt(harness);
  const available = await requestRecovery(harness, batch, {
    action: "candidates",
  });
  ok(available);
  assert.deepEqual(available.body.recovery.actions, ["candidates", "adopt"]);
  assert.deepEqual(available.body.recovery.candidates.transaction_ids, [
    decision.transaction_id,
  ]);
  await denied(abandon(harness, batch), 409, "grocery_line_locked");
  await denied(
    requestRecovery(harness, batch, {
      ...decision,
      transaction_id: "otherPurchase",
    }),
    409,
    "grocery_proof_mismatch",
  );
  assert.equal(
    ok(await requestRecovery(harness, batch, decision)).lines[0].state,
    "finished",
  );
  assert.equal(stockState(harness), "adopted");
  assert.equal(
    retireBatchRequest(harness.database, { batch_id: batch.id, number: 1 })
      .changes,
    0,
  );
  assert.equal(
    scalar(
      harness,
      "SELECT transaction_id FROM grocery_steps WHERE kind = 'stock_add'",
    ),
    decision.transaction_id,
  );
});

for (const action of ["abandon", "redraft"] as const) {
  test(`recovery can ${action} after an empty marker read`, async (context) => {
    const harness = await setup(context);
    const batch = await uncertainPurchase(harness);
    const available = await requestRecovery(harness, batch, {
      action: "candidates",
    });
    ok(available);
    assert.deepEqual(available.body.recovery.actions, [
      "candidates",
      "abandon",
      "redraft",
    ]);
    const result = await requestRecovery(harness, batch, {
      action,
      mutation_id: randomUUID(),
    });
    assert.equal(
      ok(result).lines[0].state,
      action === "abandon" ? "cancelled" : "draft",
    );
    assert.equal(stockState(harness), "abandoned");
  });
}

test("failed marker reads keep the purchase uncertain and prevent cancellation", async (context) => {
  const harness = await setup(context);
  const batch = await uncertainPurchase(harness);
  for (const failure of [429, 403, "network", "malformed"] as const) {
    harness.vendor.routes[stockLog] = () => {
      if (failure === "network") throw new Error("Connection lost");
      if (failure === "malformed") return new Response("{");
      return Response.json([], { status: failure });
    };
    await denied(abandon(harness, batch), 409, "grocery_purchase_read_retry");
    assert.equal(stockState(harness), "uncertain");
  }
  await denied(
    harness.request("/close", version(batch)),
    409,
    "grocery_batch_busy",
  );
  assert.equal(stockState(harness), "uncertain");
});

for (const cause of ["missing marker", "connection reset"] as const) {
  test(`recovery permits abandon and batch close as not verified after ${cause}`, async (context) => {
    for (const action of ["abandon", "close"] as const) {
      const harness = await setup(context);
      await uncertainPurchase(harness);
      markBackup(harness.database);
      recoverRequests(harness.database, clock);
      harness.database.exec(
        cause === "missing marker"
          ? "UPDATE grocery_steps SET stock_marker = NULL WHERE kind = 'stock_add'"
          : "UPDATE pantry_connection SET generation = generation + 1",
      );
      const batch = await currentBatch(harness);
      const calls = harness.vendor.calls.length;
      const available = await requestRecovery(harness, batch, {
        action: "candidates",
      });
      ok(available);
      assert.deepEqual(available.body.recovery.actions, ["abandon"]);
      assert.equal(available.body.recovery.outcome, "not_verified");
      if (action === "abandon") {
        const result = await abandon(harness, batch);
        assert.equal(ok(result).lines[0].state, "cancelled");
        assert.equal(result.body.recovery.outcome, "not_verified");
      } else {
        const result = await harness.request("/close", version(batch));
        assert.equal(result.status, 200, JSON.stringify(result.body));
      }
      assert.equal(stockState(harness), "abandoned");
      assert.equal(
        scalar(
          harness,
          "SELECT reason FROM grocery_steps WHERE kind = 'stock_add'",
        ),
        "not_verified",
      );
      assert.equal(harness.vendor.calls.length, calls);
    }
  });
}

test("a backup taken before claim recovers the purchase by its stored marker", async (context) => {
  const harness = await setup(context);
  stockVendor(harness);
  const batch = await frozenBatch(harness, 1);
  const directory = await mkdtemp(join(tmpdir(), "tare-marker-backup-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "tare.sqlite");
  harness.vendor.routes[stockLog] = async () => {
    assert.equal(stockState(harness), "pending");
    await harness.database.backup(file);
    return [];
  };
  let decision: ReturnType<typeof purchaseReceipt> | undefined;
  harness.vendor.routes[addPath] = ({ body }: { body: { note: string } }) => {
    assert.match(body.note, /^tare-[a-f0-9-]{36}$/);
    decision = purchaseReceipt(harness, body.note);
    return Response.json({}, { status: 500 });
  };
  await refuseRun(harness, batch, "http");
  assert.ok(decision);

  const { database, close } = openDatabase(file);
  context.after(close);
  const userId = harness.admin.user.id;
  assert.equal(stockState({ ...harness, database }), "pending");
  markBackup(database);
  recoverRequests(database, clock);
  const restoredClock = {
    now: () => new Date(clock.now().getTime() + leaseMilliseconds),
  };
  const options = { config: grocy, userId, clock: restoredClock };
  const restored = readGroceryBatch(database, options).batch;
  const line = restored?.lines[0];
  assert.ok(restored && line?.restore_hold);
  const client = createGroceryClient({
    config: grocy,
    ownerId: userId,
    fetch: harness.vendor.fetch,
  });
  const grocery = createGroceryService({
    database,
    config: grocy,
    ownerId: userId,
    clock: restoredClock,
    client,
    refresh: async () => {},
  });
  const result = await recoverBatchLine(database, {
    ...options,
    grocery,
    batchId: restored.id,
    batchRevision: restored.revision,
    line: line.number,
    lineRevision: line.revision,
    decision,
    options: { unsafeEgress: () => false },
  });
  assert.equal(result.snapshot.batch?.lines[0]?.state, "finished");
  assert.equal(stockState({ ...harness, database }), "adopted");
});
