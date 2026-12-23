import assert from "node:assert/strict";
import { budgetAdapters, vendorBudget } from "../src/agent/budget.ts";
import { agentCompletion, groceryToolSchemas } from "../src/agent/client.ts";
import { agentToolTable, lookupOutcome } from "../src/agent/tools.ts";
import {
  addReceiptLines,
  upsertBatchLine,
} from "../src/grocery/batch-store.ts";
import type { LookupAdapters } from "../src/lookup/index.ts";
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import * as auth from "./auth-support.ts";
import { agentHarness } from "./support/agent-harness.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy } from "./support/pantry-fake.ts";

const miss = { status: "ok", records: [], rejected: 0 } as const;
const apiKey = "invented-agent-placeholder";

test("a tool call stays bound to its line and a browser override survives a model write", async (context) => {
  const fake = await agentHarness(context);
  await fake.add({ amount: 2 });
  await fake.add({ name: "Example rice cakes" }, null);
  const tools = fake.toolContext();
  const { update_line, find_food } = agentToolTable;
  const sticky = await update_line(tools, { line: 1, fields: { amount: 5 } });
  assert.deepEqual(sticky, {
    saved: false,
    refused: "grocery_field_sticky",
    fields: ["amount"],
  });
  assert.deepEqual(
    await update_line(tools, { line: 2, fields: { amount: 4 } }),
    { saved: true },
  );
  assert.deepEqual(await find_food(tools, { line: 99 }), {
    error: "invalid_line",
  });
  const [first, other] = fake.read() ?? [];
  assert.deepEqual([first?.draft.amount, other?.draft.amount], [2, 4]);
  assert.equal(other?.provenance.amount, "suggestion");
  assert.deepEqual([...tools.progress], [2]);
});

test("budget exhaustion degrades a line to unresolved", async (context) => {
  const fake = await agentHarness(context);
  context.mock.method(fake.lookup.usda, "search", async () => miss);
  const search = context.mock.method(
    fake.lookup.off,
    "searchName",
    async () => miss,
  );
  const tools = fake.toolContext();
  const outcomes = [];
  for (let attempt = 0; attempt <= vendorBudget.off_search; attempt++)
    outcomes.push(await agentToolTable.search_online(tools, { line: 1 }));
  assert.deepEqual(
    outcomes.map((result) => ("outcome" in result ? result.outcome : null)),
    [...Array(vendorBudget.off_search).fill("definite_miss"), "needs_label"],
  );
  assert.equal(search.mock.callCount(), vendorBudget.off_search);
  const [line] = fake.read() ?? [];
  assert.deepEqual(
    [line?.lifecycle, line?.draft.lookup?.result, line?.draft.lookup?.sources],
    ["unresolved", "needs_label", { usda: "ok", off: "rate_limited" }],
  );
});

test("a vendor that answered rate limited is not called again in the turn", async () => {
  const calls = { off: 0, usda: 0 };
  const limited = { status: "rate_limited", retryAfterMs: 1 };
  const adapters = {
    usda: {
      search: async () => {
        calls.usda++;
        return miss;
      },
    },
    off: {
      searchName: async () => {
        calls.off++;
        return limited;
      },
    },
  } as unknown as LookupAdapters;
  const wrapped = budgetAdapters(adapters);
  await wrapped.off.searchName("a", null);
  assert.deepEqual(await wrapped.off.searchName("b", null), {
    status: "rate_limited",
    retryAfterMs: 0,
  });
  await wrapped.usda.search("a");
  assert.deepEqual(calls, { off: 1, usda: 1 });
});

test("a definite miss needs every source's status", () => {
  const ok = { usda: "ok", off: "ok" } as const;
  const cases = [
    ["no_match", ok, 0, "definite_miss"],
    ["no_match", ok, 1, "needs_label"],
    ["no_match", { ...ok, off: "rate_limited" }, 0, "needs_label"],
    ["no_match", { ...ok, usda: "unavailable" }, 0, "needs_label"],
    ["no_match", { usda: "skipped", off: "skipped" }, 0, "lookup_unavailable"],
    ["no_match", { usda: "not_called", off: "not_called" }, 0, "definite_miss"],
    ["match", ok, 0, "match"],
  ] as const;
  for (const [result, sources, rejected, expected] of cases)
    assert.equal(lookupOutcome(result, sources, rejected), expected);
});

test("grocy_lookup records one active match and blocks on an inactive collision", async (context) => {
  const fake = await agentHarness(context);
  const row = { id: 7, name: "example OAT drink", active: 1 };
  const listing = (rows: object[]) => ({ "/objects/products": rows });
  const unique = await agentToolTable.grocy_lookup(
    fake.toolContext(
      listing([row, { id: 8, name: "Example rice", active: 1 }]),
    ),
    { line: 1 },
  );
  assert.deepEqual(unique, { grocy: "matched", saved: true });
  const [line] = fake.read() ?? [];
  assert.deepEqual(
    [line?.draft.grocy_product_id, line?.provenance.grocy_product_id],
    [7, "wrapper_match"],
  );
  await fake.add({ name: "Example rice cakes" }, null);
  const collision = await agentToolTable.grocy_lookup(
    fake.toolContext(
      listing([
        { id: 9, name: "Example rice cakes", active: 1 },
        { id: 10, name: "example rice cakes", active: 0 },
      ]),
    ),
    { line: 2 },
  );
  assert.deepEqual(collision, { grocy: "inactive_collision" });
  assert.equal(fake.read()?.[1]?.draft.grocy_product_id, undefined);
});

test("a wrapper stages candidates and lookup but never a pick, and never over a browser lookup", async (context) => {
  const fake = await agentHarness(context);
  const write = (
    writer: "model" | "wrapper" | "browser",
    fields: object,
    evidence?: object,
  ) => {
    const batch = fake.readBatch();
    return upsertBatchLine(fake.database, {
      userId: fake.admin.user.id,
      config: grocy,
      clock: { now: () => auth.issuedAt },
      batchId: batch?.id ?? 0,
      batchRevision: batch?.revision ?? null,
      line: 1,
      lineRevision: batch?.lines[0]?.revision ?? null,
      writer,
      fields,
      evidence,
      unsafeText: () => false,
    });
  };
  const code = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  const lookup = {
    result: "needs_label",
    sources: { usda: "ok", off: "unavailable" },
    rejected: 0,
  };
  const source = { source: "usda", fdc_id: 7001, name: "Example food" };
  const staged = { candidates: [source], lookup };
  assert.equal(
    code(() => write("wrapper", {}, staged)),
    undefined,
  );
  assert.equal(fake.read()?.[0]?.provenance.lookup, "wrapper_match");
  const picked = {
    picked_source: {
      name: "Example food",
      serving_size: 100,
      serving_unit: "g",
      kcal: 120,
      protein_g: 3,
      carbs_g: 20,
      fat_g: 4,
      fiber_g: 1,
      source_food_id: 1,
      provenance: "verified",
    },
  };
  assert.equal(
    code(() => write("wrapper", {}, picked)),
    "invalid_request",
  );
  assert.equal(
    code(() => write("browser", {}, staged)),
    undefined,
  );
  assert.equal(
    code(() => write("wrapper", {}, staged)),
    "grocery_field_sticky",
  );
  for (const fields of [
    { barcode: { code: "04252614", amount: 1 } },
    { grocy_product_id: 3 },
    { food_id: 1 },
    { kcal: 10 },
  ])
    assert.equal(
      code(() => write("model", fields)),
      "invalid_request",
    );
});

test("a tool signature is sent back and an agent key inside it is refused", async () => {
  const model = { baseURL: "http://127.0.0.1:1/v1", model: "fixture", apiKey };
  const unsafe = configuredEgressPredicate({
    ...auth.accessConfig,
    agentModel: model,
  });
  const reply = (signature: string) =>
    Response.json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-0",
                type: "function",
                function: { name: "find_food", arguments: '{"line":1}' },
                extra_content: { google: { thought_signature: signature } },
              },
            ],
          },
        },
      ],
    });
  const complete = (signature: string) =>
    agentCompletion(
      model,
      groceryToolSchemas,
      [],
      unsafe,
      AbortSignal.timeout(5000),
      5000,
      async () => reply(signature),
    );
  const carried = await complete("invented-signature");
  assert.ok(carried.status === "ok");
  assert.deepEqual(carried.calls[0]?.wire.extra_content, {
    google: { thought_signature: "invented-signature" },
  });
  assert.equal((await complete(apiKey)).status, "agent_failed");
});

const usdaFood = (sourceId: string, name: string) => ({
  record: {
    sourceId,
    name,
    brand: null,
    basis: { dimension: "mass" },
    nutrients: { kcal: { amount: 50 } },
  },
  dataType: "Foundation",
});
const found = {
  status: "ok" as const,
  foods: [],
  malformed: 0,
  noBasis: 0,
};

test("a refused candidate search comes back as data and writes nothing", async (context) => {
  const fake = await agentHarness(context);
  const search = context.mock.method(
    fake.lookup.usda,
    "searchCandidates",
    async () => found,
  );
  const tools = fake.toolContext();
  const unconfigured = {
    ...tools,
    deps: {
      ...tools.deps,
      lookup: {
        ...tools.deps.lookup,
        usda: { ...tools.deps.lookup.usda, configured: false },
      },
    },
  };
  assert.deepEqual(
    await agentToolTable.search_food_candidates(unconfigured, { line: 1 }),
    { outcome: "lookup_unavailable" },
  );
  assert.equal(search.mock.callCount(), 0);
  for (let attempt = 0; attempt < vendorBudget.usda; attempt++)
    await agentToolTable.search_food_candidates(tools, { line: 1 });
  assert.deepEqual(
    await agentToolTable.search_food_candidates(tools, { line: 1 }),
    { outcome: "lookup_rate_limited" },
  );
  assert.equal(search.mock.callCount(), vendorBudget.usda);
  assert.equal(fake.read()?.[0]?.draft.lookup, undefined);
});

test("candidates and lookup from different tools merge and agree with the stored result", async (context) => {
  const fake = await agentHarness(context);
  const candidateSearch = context.mock.method(
    fake.lookup.usda,
    "searchCandidates",
    async () => ({ ...found, foods: [usdaFood("7001", "Example oat A")] }),
  );
  context.mock.method(fake.lookup.usda, "search", async () => miss);
  context.mock.method(fake.lookup.off, "searchName", async () => miss);
  const tools = fake.toolContext();
  await agentToolTable.search_food_candidates(tools, { line: 1 });
  const staged = fake.read()?.[0]?.draft;
  assert.equal(staged?.lookup?.result, "match");
  const online = await agentToolTable.search_online(tools, { line: 1 });
  const { draft } = fake.read()?.[0] ?? {};
  assert.deepEqual(
    draft?.candidates?.map((entry) => entry.source === "usda" && entry.fdc_id),
    [7001],
  );
  assert.deepEqual(
    [draft?.lookup?.result, "outcome" in online && online.outcome],
    ["match", "match"],
  );
  candidateSearch.mock.mockImplementation(async () => found);
  const again = await agentToolTable.search_food_candidates(tools, { line: 1 });
  assert.equal("outcome" in again && again.outcome, "match");
});

test("a browser rename clears a product id the wrapper matched", async (context) => {
  const fake = await agentHarness(context);
  await agentToolTable.grocy_lookup(
    fake.toolContext({
      "/objects/products": [{ id: 7, name: "Example oat drink", active: 1 }],
    }),
    { line: 1 },
  );
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id, 7);
  await fake.add({ name: "Example rice cakes" });
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id, undefined);

  const batch = fake.readBatch();
  addReceiptLines(fake.database, {
    userId: fake.admin.user.id,
    config: grocy,
    batchId: batch?.id ?? null,
    batchRevision: batch?.revision ?? null,
    lines: [{ name: "Example oat drink" }],
    unsafeText: () => false,
  });
  const listing = (active: number) =>
    fake.toolContext({
      "/objects/products": [{ id: 8, name: "Example oat drink", active }],
    });
  await agentToolTable.grocy_lookup(listing(1), { line: 2 });
  assert.equal(fake.read()?.[1]?.draft.grocy_product_id, 8);
  const renamed = await agentToolTable.update_line(listing(1), {
    line: 2,
    fields: { name: "Example rice drink" },
  });
  assert.deepEqual(renamed, { saved: true });
  assert.equal(fake.read()?.[1]?.draft.grocy_product_id, undefined);
});

test("a later grocy_lookup without a unique active match clears an earlier match", async (context) => {
  const fake = await agentHarness(context);
  const lookup = (active: number) =>
    agentToolTable.grocy_lookup(
      fake.toolContext({
        "/objects/products": [{ id: 7, name: "Example oat drink", active }],
      }),
      { line: 1 },
    );
  await lookup(1);
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id, 7);
  assert.deepEqual(await lookup(0), {
    grocy: "inactive_collision",
    saved: true,
  });
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id ?? null, null);

  await fake.add({ barcode: { code: "012345678905", amount: 1 } });
  const tools = fake.toolContext();
  const barcodes = (extra: number) =>
    ({
      barcodeRows: async (_user: number, form: string) => ({
        status: "ok",
        value:
          form.length === 12
            ? [{ product_id: 7 }]
            : form.length === 13 && extra
              ? [{ product_id: extra }]
              : [],
      }),
      product: async () => ({
        status: "ok",
        value: { id: 7, name: "Example oat drink", active: 1 },
      }),
    }) as unknown as typeof tools.grocery;
  await agentToolTable.grocy_lookup(
    { ...tools, grocery: barcodes(0) },
    { line: 1 },
  );
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id, 7);
  assert.deepEqual(
    await agentToolTable.grocy_lookup(
      { ...tools, grocery: barcodes(9) },
      { line: 1 },
    ),
    { grocy: "ambiguous", saved: true },
  );
  assert.equal(fake.read()?.[0]?.draft.grocy_product_id ?? null, null);
});

test("a model rename clears the agent's own lookup, product match and candidates", async (context) => {
  const fake = await agentHarness(context);
  const batch = fake.readBatch();
  addReceiptLines(fake.database, {
    userId: fake.admin.user.id,
    config: grocy,
    batchId: batch?.id ?? null,
    batchRevision: batch?.revision ?? null,
    lines: [{ name: "Example rice cakes" }],
    unsafeText: () => false,
  });
  context.mock.method(fake.lookup.usda, "search", async () => miss);
  context.mock.method(fake.lookup.off, "searchName", async () => miss);
  const tools = fake.toolContext({
    "/objects/products": [{ id: 8, name: "Example rice cakes", active: 1 }],
  });
  await agentToolTable.search_online(tools, { line: 2 });
  await agentToolTable.grocy_lookup(tools, { line: 2 });
  const [, before] = fake.read() ?? [];
  assert.deepEqual(
    [before?.draft.lookup?.result, before?.draft.grocy_product_id],
    ["no_match", 8],
  );
  const renamed = await agentToolTable.update_line(tools, {
    line: 2,
    fields: { name: "Example rice crackers" },
  });
  assert.deepEqual(renamed, { saved: true });
  const [, after] = fake.read() ?? [];
  assert.deepEqual(
    [
      after?.draft.name,
      after?.draft.lookup,
      after?.draft.candidates,
      after?.draft.grocy_product_id,
    ],
    ["Example rice crackers", undefined, undefined, undefined],
  );
});

test("an unchecked stored lookup is never reported as a definite miss", async (context) => {
  const fake = await agentHarness(context);
  const batch = fake.readBatch();
  upsertBatchLine(fake.database, {
    userId: fake.admin.user.id,
    config: grocy,
    clock: { now: () => auth.issuedAt },
    batchId: batch?.id ?? 0,
    batchRevision: batch?.revision ?? null,
    line: 1,
    lineRevision: batch?.lines[0]?.revision ?? null,
    writer: "browser",
    fields: {},
    evidence: {
      candidates: [],
      lookup: {
        result: "needs_label",
        sources: { usda: "not_called", off: "not_called" },
        rejected: 0,
      },
    },
    unsafeText: () => false,
  });
  context.mock.method(fake.lookup.usda, "searchCandidates", async () => found);
  assert.deepEqual(
    await agentToolTable.search_food_candidates(fake.toolContext(), {
      line: 1,
    }),
    { outcome: "needs_label", foods: [] },
  );
});

test("an OFF answer with HTTP 429 stops later OFF calls in the turn", async (context) => {
  const fake = await agentHarness(context);
  const search = context.mock.method(
    fake.lookup.off,
    "searchName",
    async () =>
      ({ status: "unavailable", reason: "http", httpStatus: 429 }) as const,
  );
  const { off } = fake.toolContext().deps.lookup;
  await off.searchName("a", null);
  assert.equal((await off.searchName("b", null)).status, "rate_limited");
  assert.equal(search.mock.callCount(), 1);
});
