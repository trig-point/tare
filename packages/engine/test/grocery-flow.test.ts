import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { applyMigrations, openDatabase, writeTransaction } from "../src/db.ts";
import { insertOwnedFood, ownedFoodValues } from "../src/foods/create.ts";
import {
  canonical,
  createGroceryService,
  type GroceryService,
  groceryPlan,
  groceryProposal,
  groceryStatus,
  legacyGroceryPlan,
} from "../src/grocery/flow.ts";
import { groceryOperations } from "../src/grocery/operations.ts";
import { newRunnerId, runnerIdPattern } from "../src/grocery/reserved-ids.ts";
import * as store from "../src/grocery/store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { executeOperation } from "../src/operations/registry.ts";
import {
  grocyLocators,
  guardPantryResponse,
  isGroceryOperation,
} from "../src/pantry/egress.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import type { PantryService } from "../src/pantry/service.ts";
import {
  accessConfig,
  assertionHeader,
  dummyHash,
  mcpSession,
  signAccessToken,
} from "./auth-support.ts";
import { containerFood } from "./support/container-food.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  grocyFetch,
  json,
} from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const linked = { ...grocy, publicUrl: "http://grocy/" };
const clock = { now: () => new Date("2026-01-01T00:00:00.000Z") };
const rice = {
  food: {
    create: {
      name: "Example jasmine rice",
      serving_size: 45,
      serving_unit: "g",
      kcal: 160,
      carbs_g: 36,
      provenance: "label" as const,
      source: "Example package label",
    },
  },
  unit: { create: { name: "Serving", name_plural: "Servings" } },
  location: { create: { name: "Pantry" } },
  product: { create: { name: "Example rice" } },
  barcode: { code: "0001234567890", amount: 1 },
  amount: 2.5,
  purchased_date: "2026-01-01",
  best_before_date: "never",
  quantity_per_serving: 1,
};

/** Grocy rows answer exact `column=value` filters and grow on POST; every method is recorded. */
async function setup(context: TestContext, barcodeQueries?: string[]) {
  const tables: Record<string, Record<string, unknown>[]> = {
    quantity_units: [],
    locations: [],
    products: [],
    product_barcodes: [],
    stock_log: [],
  };
  const routes = Object.fromEntries(
    Object.keys(tables).flatMap((table) => [
      [
        `/objects/${table}`,
        ({ search, body }: { search: URLSearchParams; body: unknown }) =>
          body
            ? {
                created_object_id: String(
                  (tables[table] ?? []).push({
                    active: 1,
                    ...(body as object),
                    id: (tables[table]?.length ?? 0) + 10,
                  }) + 9,
                ),
              }
            : (tables[table] ?? []).filter((row) =>
                search.getAll("query[]").every((filter) => {
                  const [column, value] = filter.split(/[=>]/);
                  return filter.includes(">")
                    ? Number(row[column ?? ""]) > Number(value)
                    : String(row[column ?? ""]) === value;
                }),
              ),
      ],
      [
        `/objects/${table}/:id`,
        ({ id }: { id: string }) =>
          tables[table]?.find((row) => row.id === Number(id)) ??
          Response.json({}, { status: 404 }),
      ],
    ]),
  );
  const grocyState = { version: "4.7.1", loseAdd: false, refreshes: 0 };
  const fake = grocyFetch({
    ...routes,
    "/system/info": () => ({ grocy_version: { Version: grocyState.version } }),
    "/stock/products/:id/add": ({
      id,
      body,
    }: {
      id: string;
      body: Record<string, unknown>;
    }) => {
      const row = {
        ...body,
        id: (tables.stock_log?.length ?? 0) + 42,
        product_id: Number(id),
        transaction_id: String((tables.stock_log?.length ?? 0) + 9000),
        undone: 0,
      };
      tables.stock_log?.push(row);
      if (grocyState.loseAdd) throw new Error("Response lost");
      return [row];
    },
    "/stock/transactions/:id": ({ id }: { id: string }) =>
      tables.stock_log?.filter((row) => row.transaction_id === id),
  });
  const methods: string[] = [];
  const wired: Record<string, object> = {};
  // The owner exists only after the app does, so services are wired in afterwards.
  const late = (name: string) =>
    new Proxy({} as never, {
      get: (_target, key) => Reflect.get(wired[name] ?? {}, key),
    });
  const harness = await twoUsers(context, "access", {
    pantry: late("pantry"),
    stock: disabledStock,
    grocery: late("grocery"),
    config: { ...accessConfig, grocy: linked },
  });
  const { database, admin } = harness;
  wired.pantry = createPantryService({
    database,
    config: linked,
    ownerId: admin.user.id,
    clock,
  });
  wired.grocery = createGroceryService({
    database,
    config: grocy,
    ownerId: admin.user.id,
    clock,
    refresh: async () => grocyState.refreshes++,
    client: createGroceryClient({
      config: grocy,
      ownerId: admin.user.id,
      fetch: (url, init) => {
        methods.push(init?.method ?? "GET");
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith("/product_barcodes"))
          barcodeQueries?.push(...parsed.searchParams.getAll("query[]"));
        return fake.fetch(url, init);
      },
    }),
  });
  const changes = () =>
    database.prepare("SELECT total_changes() AS count").get();
  return { ...harness, tables, methods, changes, fake, grocyState, wired };
}

const reuse = {
  ...rice,
  unit: { id: 4 },
  location: { id: 3 },
  product: { id: 1 },
};
/** The rice example already in Grocy: unit 4, location 3, product 1 and its barcode; unit 5 is unused. */
function seed(tables: Record<string, Record<string, unknown>[]>) {
  tables.quantity_units?.push(
    { id: 4, name: "Serving", name_plural: "Servings", active: 1 },
    { id: 5, name: "Gram", name_plural: "Grams", active: 1 },
  );
  tables.locations?.push({ id: 3, name: "Pantry", active: 1 });
  tables.products?.push({
    id: 1,
    name: "Example rice",
    active: 1,
    location_id: 3,
    qu_id_stock: 4,
    qu_id_purchase: 4,
    qu_id_consume: 4,
    qu_id_price: 4,
    default_best_before_days: -1,
    min_stock_amount: 0,
    enable_tare_weight_handling: 0,
  });
  tables.product_barcodes?.push({
    id: 8,
    product_id: 1,
    barcode: "0001234567890",
    qu_id: 4,
    amount: 1,
  });
}

test("propose_grocery refuses a per-container food and plans an ordinary one", async (context) => {
  const { admin, database, tables } = await setup(context);
  seed(tables);
  const own = Number(
    database
      .prepare(
        "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, 'Synthetic rice', 45, 'g', 160, 'estimated')",
      )
      .run(admin.user.id).lastInsertRowid,
  );
  const propose = (food_id: number) =>
    json(admin, "/api/pantry/groceries/proposal", {
      ...reuse,
      food: { food_id },
    });
  const refused = await propose(containerFood(database, admin.user.id));
  assert.deepEqual(
    [refused.status, refused.body.error.code],
    [409, "container_food_not_bindable"],
  );
  assert.equal((await propose(own)).body.outcome, "plan");
});

test("propose_grocery plans from empty Grocy and from reuse with no write, and blocks collisions", async (context) => {
  const { admin, tables, methods, changes } = await setup(context);
  const before = changes();
  const propose = (body: unknown) =>
    json(admin, "/api/pantry/groceries/proposal", body);
  const empty = await propose(rice);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.outcome, "plan");
  assert.deepEqual(empty.body.steps, [
    "unit",
    "location",
    "product",
    "barcode",
    "stock_add",
  ]);
  assert.deepEqual(empty.body.food, {
    name: "Example jasmine rice",
    serving_size: 45,
    serving_unit: "g",
    kcal: 160,
  });
  assert.deepEqual(empty.body.plan.overlaps, []);
  assert.equal(empty.body.plan.food.create.protein_g, null);
  const unsourced = { ...rice.food.create, source: undefined };
  assert.equal(
    (await propose({ ...rice, food: { create: unsourced } })).body.error.code,
    "label_source_required",
  );
  const spaced = { create: { name: "Serving", name_plural: "Servings " } };
  assert.equal((await propose({ ...rice, unit: spaced })).status, 400);

  seed(tables);
  const padded = { ...rice, barcode: { code: "001234567890", amount: 1 } };
  const blocked = await propose(padded);
  assert.equal(blocked.body.outcome, "blocked");
  assert.equal(blocked.body.plan, null);
  assert.deepEqual(blocked.body.issues, [
    { code: "unit_exists", id: 4 },
    { code: "location_exists", id: 3 },
    { code: "product_exists", id: 1 },
    { code: "barcode_taken", id: 1 },
  ]);
  const reused = await propose(reuse);
  assert.equal(reused.body.outcome, "plan");
  assert.deepEqual(reused.body.steps, ["stock_add"]);
  assert.equal(reused.body.plan.barcode, null);
  const product = tables.products?.[0] as Record<string, unknown>;
  for (const [body, change, code, id] of [
    [
      { barcode: { code: "0001234567890", amount: 6 } },
      {},
      "barcode_differs",
      1,
    ],
    [{ barcode: null, product: { id: 99 } }, {}, "product_missing", 99],
    [{ unit: { id: 5 } }, {}, "unit_mismatch", 4],
    [{}, { enable_tare_weight_handling: 1 }, "product_tare", 1],
    [{}, { active: 0 }, "product_inactive", 1],
  ] as const) {
    Object.assign(product, change);
    const { issues } = (await propose({ ...reuse, ...body })).body;
    assert.deepEqual(issues, [{ code, id }]);
  }

  assert.deepEqual(changes(), before);
  assert.equal(methods.includes("POST"), false);
});

test("grocery reads list overlaps, bindings and live purchase candidates", async (context) => {
  const { admin, database, tables, wired } = await setup(context);
  seed(tables);
  const propose = (body: unknown) =>
    json(admin, "/api/pantry/groceries/proposal", body);
  const open = async (body: unknown, mutationId: string) => {
    const { plan, steps } = (await propose(body)).body;
    return writeTransaction(database, (scope) =>
      store.insertGroceryRequest(
        scope,
        {
          ownerId: admin.user.id,
          userId: admin.user.id,
          mutationId,
          plan: JSON.stringify(plan),
          restoreNonce: plan.restore_nonce,
          steps,
          food: { values: ownedFoodValues(plan.food.create) },
        },
        clock,
      ),
    ).request;
  };
  const mutationId = "00000000-0000-4000-8000-000000000001";
  const request = await open(reuse, mutationId);
  const { plan: linked } = await (
    wired.grocery as GroceryService
  ).proposeLinked(admin.user.id, {
    ...reuse,
    barcode: { code: "12345670", amount: 1 },
  });
  assert.ok(linked);
  assert.equal(linked.barcode, null);
  assert.deepEqual(linked.overlaps, []);

  const claim = store.claimGroceryStep(
    database,
    { request_id: request.id, number: 1 },
    clock,
    { product_id: 1, stock_log_max: 41 },
  );
  assert.ok(claim);
  store.finalizeGroceryStep(
    database,
    claim,
    { status: "uncertain", reason: "timeout" },
    clock,
  );
  tables.stock_log?.push(
    ...[41, 42, 43].map((id) => ({
      id,
      product_id: 1,
      amount: 2.5,
      best_before_date: "2999-12-31",
      purchased_date: "2026-01-01",
      transaction_id: `tx${id}`,
      transaction_type: "purchase",
      location_id: 3,
      undone: id === 43 ? 1 : 0,
    })),
  );

  const status = () =>
    json(admin, "/api/pantry/groceries/status", { mutation_id: mutationId });
  const uncertain = (await status()).body;
  assert.equal(uncertain.request.steps[0].state, "uncertain");
  assert.deepEqual(uncertain.request.candidates, {
    transactions: ["tx42"],
    complete: true,
  });
  assert.deepEqual(uncertain.open, [
    { mutation_id: mutationId, state: "open" },
  ]);
  assert.deepEqual((await propose(reuse)).body.plan.overlaps, [mutationId]);
  const brown = (name: string, code: string) => ({
    ...reuse,
    product: { create: { name } },
    barcode: { code, amount: 1 },
  });
  const padded = "00000000-0000-4000-8000-000000000002";
  await open(brown("Brown rice", "0098765432109"), padded);
  assert.deepEqual(
    (await propose(brown("Wild rice", "098765432109"))).body.plan.overlaps,
    [padded],
  );

  const bind = database.prepare(
    "INSERT OR REPLACE INTO pantry_bindings VALUES (?, 1, 'food', ?, ?, 4, 1, 'valid', ?)",
  );
  bind.run(admin.user.id, request.food_id, 1, randomUUID());
  const owned = { ...reuse, food: { food_id: request.food_id } };
  const bound = (await propose(owned)).body.plan;
  assert.equal(bound.binding_seen.status, "valid");
  assert.equal(bound.food_seen, request.food_fingerprint);
  bind.run(admin.user.id, request.food_id, 7, randomUUID());
  assert.deepEqual((await propose(owned)).body.issues, [
    { code: "food_bound", id: 7 },
  ]);

  database.prepare("UPDATE pantry_connection SET reset_required = 1").run();
  assert.equal((await status()).body.request.candidates, null);
  const unknown = { mutation_id: "00000000-0000-4000-8000-000000000009" };
  assert.equal(
    (await json(admin, "/api/pantry/groceries/status", unknown)).status,
    404,
  );
});

test("grocery responses withhold the private Grocy address while the public link stays", async (context) => {
  assert.deepEqual(grocyLocators("http://grocy:9283/api"), [
    "http://grocy:9283",
    "//grocy:9283",
    "//grocy",
    "grocy:9283",
  ]);
  const frame = `event: message\ndata: ${JSON.stringify({ text: "HTTP://10.0.0.5:9283/api" })}\n\n`;
  const sse = await guardPantryResponse(
    new Response(frame, { headers: { "content-type": "text/event-stream" } }),
    "invented-secret",
    grocyLocators("http://10.0.0.5:9283/api"),
  );
  assert.equal(await sse.text(), "");

  for (const operation of groceryOperations)
    assert.ok(isGroceryOperation(operation.name), operation.name);
  const { admin, app, database } = await setup(context);
  const copied = { ...rice, product: { create: { name: "http://grocy/api" } } };
  const http = await admin.request("/api/pantry/groceries/proposal", {
    method: "POST",
    body: JSON.stringify(copied),
  });
  assert.equal(http.status, 503);
  assert.deepEqual(await http.json(), {
    error: { code: "pantry_response_withheld" },
  });
  const plain = await json(admin, "/api/pantry/groceries/proposal", rice);
  assert.equal(plain.body.outcome, "plan");
  assert.equal(
    (await json(admin, "/api/pantry/link")).body.url,
    "http://grocy/",
  );

  await mcpSession(context, { app, database }, admin.user.id);
  const headers = {
    ...assertionHeader(
      await signAccessToken({ sub: "", common_name: "example-agent" }),
    ),
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const send = (body: unknown, session?: string) =>
    app.request("/mcp", {
      method: "POST",
      headers: {
        ...headers,
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(body),
    });
  const initialized = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "synthetic", version: "1" },
    },
  });
  const session = initialized.headers.get("mcp-session-id") ?? "";
  await initialized.text();
  const call = (name: string, args: unknown, id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const read = await send(call("read_grocery", {}, 2), session);
  assert.match(await read.text(), /restore_nonce/);
  for (const body of [
    call("propose_grocery", copied, 3),
    [call("whoami", {}, 4), call("propose_grocery", copied, 5)],
  ])
    assert.equal(
      (await (await send(body, session)).text()).includes("//grocy"),
      false,
    );
});

const mutation = (digit: number) =>
  `00000000-0000-4000-8000-00000000000${digit}`;
async function runner(context: TestContext) {
  const harness = await setup(context);
  const call = (path: string) => (body: unknown) =>
    json(harness.admin, `/api/pantry/groceries${path}`, body);
  const posts = () =>
    harness.methods.filter((method) => method === "POST").length;
  const binding = () =>
    harness.database
      .prepare(
        "SELECT product_id, stock_unit_id, change_token FROM pantry_bindings",
      )
      .get() as { product_id: number; change_token: string } | undefined;
  return {
    ...harness,
    propose: call("/proposal"),
    execute: call(""),
    status: call("/status"),
    adopt: call("/adopt"),
    abandon: call("/abandon"),
    posts,
    binding,
  };
}

test("resumed grocery writes refuse changed or unreadable Grocy dependencies", async (context) => {
  const barcode = { id: 9, barcode: rice.barcode.code, qu_id: 4, amount: 1 };
  const withBarcode = {
    ...reuse,
    barcode: { ...rice.barcode, code: "001234567890" },
  };
  const create = { name: "Pasta" };
  const newProduct = { ...reuse, product: { create }, barcode: null };
  const newUnit = { ...newProduct, unit: rice.unit };
  const newLocation = { ...newProduct, location: rice.location };
  const driftCases = [
    [
      "barcode assigned elsewhere",
      withBarcode,
      "product_barcodes",
      { ...barcode, product_id: 21 },
    ],
    [
      "barcode already on product",
      withBarcode,
      "product_barcodes",
      { ...barcode, product_id: 1 },
    ],
    ["product inactive", withBarcode, "products", { active: 0 }],
    ["product missing", withBarcode, "products", null],
    [
      "barcode product tare enabled",
      withBarcode,
      "products",
      { enable_tare_weight_handling: 1 },
    ],
    [
      "barcode product stock unit changed",
      withBarcode,
      "products",
      { qu_id_stock: 5 },
    ],
    ["barcode unit inactive", withBarcode, "quantity_units", { active: 0 }],
    ["unit name taken", newUnit, "quantity_units", { id: 6 }],
    ["location name taken", newLocation, "locations", { id: 6 }],
    ["product name taken", newProduct, "products", { ...create, id: 6 }],
    ["product location inactive", newProduct, "locations", { active: 0 }],
    ["product unit inactive", newProduct, "quantity_units", { active: 0 }],
  ] as const;
  const malformed = [
    "malformed barcode response",
    withBarcode,
    "product_barcodes",
    { barcode: barcode.barcode },
  ] as const;
  for (const [name, proposal, table, change] of [...driftCases, malformed]) {
    await context.test(name, async (subtest) => {
      const { propose, execute, tables, posts, fake } = await runner(subtest);
      seed(tables);
      const previous = tables[table]?.[0];
      tables.product_barcodes = [];
      if (proposal.unit === rice.unit) tables.quantity_units = [];
      if (proposal.location === rice.location) tables.locations = [];
      const { plan } = (await propose(proposal)).body;
      const run = () => execute({ mutation_id: mutation(1), plan });
      const version = fake.routes["/system/info"];
      let reads = 0;
      fake.routes["/system/info"] = () => ({
        grocy_version: { Version: ++reads === 1 ? "4.7.1" : "4.8.0" },
      });
      assert.equal((await run()).body.request.stopped, "unsupported_version");
      assert.equal(posts(), 0);
      fake.routes["/system/info"] = version;
      tables[table] = change
        ? [
            {
              ...(table === "product_barcodes" ? undefined : previous),
              ...change,
            },
          ]
        : [];
      const stopped =
        name === malformed[0]
          ? "pantry_read_failed"
          : "grocery_product_changed";
      const { request } = (await run()).body;
      assert.equal(posts(), 0);
      assert.equal(request.stopped, stopped);
      assert.equal(request.steps[0].state, "pending");
    });
  }
});

test("trusted UPC-E round trips through operations and overlaps equivalent UPC-A", async (context) => {
  const queries: string[] = [];
  const { database, admin, wired, grocyState, tables } = await setup(
    context,
    queries,
  );
  seed(tables);
  const [propose, execute] = groceryOperations;
  assert.ok(propose && execute);
  const options = { trustedBarcodeFormat: "upc_e" } as const;
  const identity = { person: admin.user, credential: "access" } as const;
  const grocery = wired.grocery as ReturnType<typeof createGroceryService>;
  const deps = {
    database,
    clock,
    dummyHash,
    verifyPassword: async () => false,
    signInLimiter: { waiting: 0 },
    config: accessConfig,
    grocery,
  };
  const run = (op: typeof propose, input: unknown, trusted = false) =>
    executeOperation(op, input, identity, deps, trusted ? options : undefined);
  const planFor = async (input: unknown, trusted = false) =>
    groceryProposal.parse((await run(propose, input, trusted)).body).plan;
  const upca = { code: "042100005264", amount: 1 };
  grocyState.loseAdd = true;
  const open = await planFor({ ...reuse, barcode: upca });
  await run(execute, { mutation_id: mutation(1), plan: open });
  tables.product_barcodes?.pop();
  queries.length = 0;
  const barcode = { ...upca, code: "04252614" };
  const product = { create: { name: "Other product" } };
  const plan = await planFor({ ...reuse, product, barcode }, true);
  assert.equal(plan?.barcode?.format, "upc_e");
  assert.deepEqual(plan.overlaps, [mutation(1)]);
  for (const code of [barcode.code, upca.code, `0${upca.code}`])
    assert.ok(queries.includes(`barcode=${code}`));
  const mutation_id = mutation(2);
  const input = { mutation_id, plan };
  await assert.rejects(run(execute, input, true), { code: "invalid_request" });
  const legacyInput = { ...input, plan: { ...plan, barcode } };
  grocyState.loseAdd = false;
  const result = await run(execute, legacyInput, true);
  assert.equal(groceryStatus.parse(result.body).request?.state, "completed");
});

test("execute_grocery sets up the rice plan once from empty Grocy and from reuse, and replays", async (context) => {
  const { propose, execute, member, tables, posts, binding, grocyState } =
    await runner(context);
  const { plan } = (await propose(rice)).body;
  const first = await execute({ mutation_id: mutation(1), plan });
  assert.equal(first.body.request.state, "completed");
  assert.equal(posts(), 5);
  assert.equal(tables.products?.[0]?.default_best_before_days, -1);
  assert.deepEqual(
    [tables.stock_log?.[0]?.amount, tables.stock_log?.[0]?.best_before_date],
    [2.5, "2999-12-31"],
  );
  assert.equal(binding()?.product_id, 10);
  assert.equal(grocyState.refreshes, 1);
  const replayed = await execute({ mutation_id: mutation(1), plan });
  assert.deepEqual(replayed.body.request, first.body.request);
  assert.equal(posts(), 5);
  const changed = { ...plan, amount: 3 };
  assert.equal(
    (await execute({ mutation_id: mutation(1), plan: changed })).body.error
      .code,
    "grocery_conflict",
  );
  const other = await json(member, "/api/pantry/groceries", {
    mutation_id: mutation(2),
    plan,
  });
  assert.equal(other.status, 403);

  const before = binding()?.change_token;
  const again = await propose({
    ...rice,
    food: { food_id: first.body.request.food_id },
    unit: { id: 10 },
    location: { id: 10 },
    product: { id: 10 },
  });
  assert.deepEqual(again.body.steps, ["stock_add"]);
  const bought = await execute({
    mutation_id: mutation(3),
    plan: again.body.plan,
  });
  assert.equal(bought.body.request.state, "completed");
  assert.equal(posts(), 6);
  assert.notEqual(binding()?.change_token, before);
});

test("a food edit during a run stops the plan before the next send", async (context) => {
  const { propose, execute, database, fake, posts } = await runner(context);
  const first = await execute({
    mutation_id: mutation(1),
    plan: (await propose(rice)).body.plan,
  });
  const foodId = first.body.request.food_id;
  const owned = {
    ...rice,
    food: { food_id: foodId },
    unit: { id: 10 },
    location: { id: 10 },
    product: { id: 10 },
  };
  const editDuring = async (path: string, mutationId: string) => {
    const { plan } = (await propose(owned)).body;
    const held = fake.hold(path);
    const running = execute({ mutation_id: mutationId, plan });
    await held.reached;
    database
      .prepare("UPDATE foods SET kcal = kcal + 1 WHERE id = ?")
      .run(foodId);
    held.release();
    return (await running).body;
  };
  const inserting = await editDuring("/objects/products/10", mutation(2));
  assert.equal(inserting.error.code, "grocery_plan_changed");
  const sending = await editDuring("/objects/stock_log", mutation(3));
  assert.equal(sending.request.stopped, "grocery_plan_changed");
  assert.equal(sending.request.state, "open");
  assert.equal(posts(), 5);
  const stored = database
    .prepare("SELECT mutation_id FROM grocery_requests ORDER BY id")
    .all();
  assert.deepEqual(stored, [
    { mutation_id: mutation(1) },
    { mutation_id: mutation(3) },
  ]);
});

test("a lost purchase response is never resent and is adopted only with a matching transaction", async (context) => {
  const {
    propose,
    execute,
    status,
    adopt,
    tables,
    posts,
    binding,
    grocyState,
  } = await runner(context);
  seed(tables);
  const { plan } = (await propose(reuse)).body;
  grocyState.loseAdd = true;
  const lost = await execute({ mutation_id: mutation(1), plan });
  assert.equal(lost.body.request.steps[0].state, "uncertain");
  grocyState.loseAdd = false;
  await execute({ mutation_id: mutation(1), plan });
  assert.equal(posts(), 1);
  const { request, restore_nonce } = (
    await status({ mutation_id: mutation(1) })
  ).body;
  assert.deepEqual(request.candidates, {
    transactions: ["9000"],
    complete: true,
  });
  tables.stock_log?.push({
    ...tables.stock_log[0],
    id: 43,
    amount: 1,
    transaction_id: "9500",
  });
  const proof = { request_mutation_id: mutation(1), number: 1, restore_nonce };
  for (const [given, code] of [
    [{ transaction_id: "9500" }, "grocery_proof_mismatch"],
    [{ transaction_id: "9999" }, "grocery_proof_mismatch"],
    [{ object_id: 1 }, "grocery_proof_ambiguous"],
  ] as const) {
    const refused = await adopt({
      ...proof,
      mutation_id: mutation(2),
      ...given,
    });
    assert.equal(refused.body.error.code, code);
  }
  const adopted = await adopt({
    ...proof,
    mutation_id: mutation(3),
    transaction_id: "9000",
  });
  assert.equal(adopted.body.request.state, "completed");
  assert.equal(binding()?.product_id, 1);
  assert.equal(grocyState.refreshes, 1);
  const replay = await adopt({
    ...proof,
    mutation_id: mutation(3),
    transaction_id: "9000",
  });
  assert.equal(replay.body.request.state, "completed");
  assert.equal(posts(), 1);
});

test("one plan runs at a time, stops on drift or an unsupported version, and shutdown drains a send", async (context) => {
  const { propose, execute, database, tables, posts, fake, grocyState, wired } =
    await runner(context);
  const { plan } = (await propose(rice)).body;
  const run = () => execute({ mutation_id: mutation(1), plan });
  let held = fake.hold("/objects/products/10");
  const first = run();
  await held.reached;
  assert.equal(
    (await execute({ mutation_id: mutation(2), plan })).body.error.code,
    "grocery_busy",
  );
  assert.equal((await run()).body.error.code, "grocery_in_progress");
  const product = tables.products?.[0] as Record<string, unknown>;
  product.enable_tare_weight_handling = 1;
  held.release();
  assert.equal((await first).body.request.stopped, "grocery_product_changed");
  assert.equal(posts(), 4);
  product.enable_tare_weight_handling = 0;
  grocyState.version = "4.8.0";
  assert.equal((await run()).body.request.stopped, "unsupported_version");
  assert.equal(posts(), 4);

  grocyState.version = "4.7.1";
  held = fake.hold("/stock/products/10/add");
  const last = run();
  await held.reached;
  const drained = (wired.grocery as { stop(): Promise<void> }).stop();
  held.release();
  await drained;
  const stored = database
    .prepare("SELECT state FROM grocery_requests WHERE mutation_id = ?")
    .get(mutation(1));
  assert.deepEqual(stored, { state: "completed" });
  assert.equal((await last).body.request.state, "completed");
  assert.equal(posts(), 5);
  assert.equal((await propose(rice)).body.error.code, "pantry_stopping");

  const before = await runner(context);
  const early = (await before.propose(rice)).body.plan;
  const reading = before.fake.hold("/objects/products/10");
  const unsent = before.execute({ mutation_id: mutation(3), plan: early });
  await reading.reached;
  const stopped = (before.wired.grocery as { stop(): Promise<void> }).stop();
  reading.release();
  await stopped;
  assert.equal((await unsent).body.request.stopped, "pantry_stopping");
  assert.equal(before.posts(), 4);
});

test("a plan from before a restore cannot start, and abandon works while reset is required", async (context) => {
  const { propose, execute, abandon, database, tables, posts, grocyState } =
    await runner(context);
  seed(tables);
  const stale = (await propose(reuse)).body.plan;
  grocyState.loseAdd = true;
  const plan = (await propose({ ...reuse, amount: 1 })).body.plan;
  await execute({ mutation_id: mutation(1), plan });
  database
    .prepare("UPDATE grocery_restore_nonce SET nonce = ?")
    .run("0".repeat(32));
  assert.equal(
    (await execute({ mutation_id: mutation(2), plan: stale })).body.error.code,
    "grocery_plan_changed",
  );
  database.prepare("UPDATE pantry_connection SET reset_required = 1").run();
  const ending = { mutation_id: mutation(3), request_mutation_id: mutation(1) };
  for (const attempt of [1, 2])
    assert.equal(
      (await abandon(ending)).body.request.state,
      "abandoned",
      `attempt ${attempt}`,
    );
  assert.equal(
    (await execute({ mutation_id: mutation(1), plan })).body.request.state,
    "abandoned",
  );
  assert.equal(posts(), 1);
});

test("confirm plans keep the legacy hash and replay without a second write", async (context) => {
  const { admin, database, wired, propose, posts } = await runner(context);
  const userId = admin.user.id;
  const service = wired.grocery as ReturnType<typeof createGroceryService>;
  const plan = legacyGroceryPlan.parse(
    (await propose({ ...rice, barcode: null })).body.plan,
  );
  // Byte-for-byte JSON of a plan stored before the optional barcode format existed.
  const text = `{"food":{"create":{"name":"Example jasmine rice","serving_size":45,"serving_unit":"g","kcal":160,"protein_g":null,"carbs_g":36,"fat_g":null,"fiber_g":null,"kcal_low":null,"kcal_high":null,"provenance":"label","source":"Example package label","source_food_id":null}},"unit":{"create":{"name":"Serving","name_plural":"Servings"}},"location":{"create":{"name":"Pantry"}},"product":{"create":{"name":"Example rice"}},"barcode":null,"amount":2.5,"purchased_date":"2026-01-01","best_before_date":"never","quantity_per_serving":1,"food_seen":null,"generation":1,"restore_nonce":"${plan.restore_nonce}","binding_seen":null,"overlaps":[]}`;
  assert.equal(JSON.stringify(plan), text);
  assert.equal(JSON.stringify(groceryPlan.parse(plan)), text);
  const hash = createHash("sha256").update(text).digest("hex");
  const mutationId = mutation(1);
  const stored = writeTransaction(database, (scope) =>
    store.insertGroceryRequest(
      scope,
      {
        ownerId: userId,
        userId,
        mutationId,
        plan: text,
        restoreNonce: plan.restore_nonce,
        steps: ["unit", "location", "product", "stock_add"],
        food: { values: ownedFoodValues(rice.food.create) },
      },
      clock,
    ),
  );
  assert.equal(stored.request.plan_hash, hash);
  const input = { mutation_id: mutationId, plan: groceryPlan.parse(plan) };
  assert.throws(
    () =>
      service.saveMapping(userId, {
        key: { kind: "barcode", code: "012345678905" },
        requestMutationId: mutationId,
        storeUnit: "pack",
        stockPerUnitMicros: 1_000_000,
        shelfLifeDays: null,
        packText: "",
        barcodeAmount: 1,
      }),
    { code: "grocery_not_completed" },
  );
  const completed = await service.execute(userId, input);
  assert.equal(completed.request?.state, "completed");
  assert.equal(posts(), 4);
  assert.deepEqual(await service.execute(userId, input), completed);
  assert.equal(posts(), 4);
});

test("saved grocery mappings replay, report live drift and stay fenced after reset", async (context) => {
  const queries: string[] = [];
  const { database, admin, member, wired, tables, fake } = await setup(
    context,
    queries,
  );
  const service = wired.grocery as ReturnType<typeof createGroceryService>;
  const pantry = wired.pantry as ReturnType<typeof createPantryService>;
  const userId = admin.user.id;
  const requestMutationId = mutation(1);
  const options = { trustedBarcodeFormat: "upc_e" } as const;
  const key = { kind: "barcode", code: "12345670" } as const;
  const equivalent = { kind: "barcode", code: "00123456000070" } as const;
  const storeKey = {
    kind: "store",
    issuer: "example-mart",
    productId: "PACK/123",
  } as const;
  const input = {
    key: equivalent,
    requestMutationId,
    storeUnit: "pack",
    stockPerUnitMicros: 2_500_000,
    shelfLifeDays: 30,
    packText: "  Zwei   Größen ",
    barcodeAmount: 1,
  };
  const expectedQueries = [
    "12345670",
    "123456000070",
    "0123456000070",
    equivalent.code,
  ].map((code) => `barcode=${code}`);
  const storeInput = { ...input, key: storeKey, barcodeAmount: null };
  const storeScan = { ...storeKey, packText: "zwei gro\u0308ssen" };
  assert.throws(() => service.saveMapping(userId, input), {
    code: "grocery_not_completed",
  });
  assert.throws(() => service.saveMapping(member.user.id, input), {
    code: "forbidden",
  });
  await assert.rejects(service.lookupMapping(member.user.id, equivalent), {
    code: "forbidden",
  });
  assert.throws(
    () => service.saveMapping(userId, { ...input, storeUnit: "" }),
    { code: "mapping_invalid" },
  );
  assert.throws(
    () =>
      service.saveMapping(userId, {
        ...input,
        key: { ...key, code: "123456789" },
      }),
    { code: "barcode_not_retail" },
  );

  const proposed = await service.propose(
    userId,
    { ...rice, barcode: { code: key.code, amount: 1 } },
    options,
  );
  assert.ok(proposed.plan);
  assert.deepEqual(queries, expectedQueries);
  const result = await service.execute(
    userId,
    { mutation_id: requestMutationId, plan: proposed.plan },
    options,
  );
  assert.equal(result.request?.state, "completed");
  const row = tables.product_barcodes?.[0];
  assert.ok(row);
  assert.equal(row.barcode, key.code);
  assert.throws(
    () => service.saveMapping(userId, { ...input, barcodeAmount: 2 }),
    { code: "mapping_barcode_amount" },
  );

  const saved = service.saveMapping(userId, input);
  assert.deepEqual(service.saveMapping(userId, input), saved);
  assert.equal(saved.details.stockPerUnitMicros, 2_500_000);
  assert.throws(
    () => service.saveMapping(userId, { ...input, shelfLifeDays: 31 }),
    { code: "mapping_conflict" },
  );
  assert.deepEqual(await service.lookupMapping(userId, key), {
    kind: "missing",
  });
  assert.deepEqual(await service.lookupMapping(userId, key, options), saved);
  const looked = await service.lookupMapping(userId, key, options);
  assert.equal(
    looked.kind === "mapped" && looked.details.stockPerUnitMicros,
    2_500_000,
  );
  assert.throws(() => service.saveMapping(userId, { ...input, key }, options), {
    code: "mapping_conflict",
  });
  queries.length = 0;
  assert.deepEqual(await service.lookupMapping(userId, equivalent), saved);
  assert.deepEqual(queries.sort(), [...expectedQueries].sort());

  const stored = service.saveMapping(userId, storeInput);
  assert.deepEqual(await service.lookupMapping(userId, storeScan), stored);
  const expectStale = async (reason: string) =>
    assert.deepEqual(await service.lookupMapping(userId, equivalent), {
      kind: "stale",
      reason,
    });
  assert.deepEqual(
    await service.lookupMapping(userId, {
      ...storeScan,
      packText: "three bags",
    }),
    {
      kind: "stale",
      reason: "pack_changed",
    },
  );
  const blank = { ...storeKey, productId: "NO-PACK-TEXT" };
  service.saveMapping(userId, { ...storeInput, key: blank, packText: "" });
  assert.deepEqual(
    await service.lookupMapping(userId, { ...blank, packText: "" }),
    {
      kind: "stale",
      reason: "pack_changed",
    },
  );

  for (const [field, value, reason] of [
    ["status", "product_missing", "binding_status"],
    ["product_id", 99, "product_changed"],
    ["stock_unit_id", 99, "stock_unit_changed"],
    ["quantity_per_serving", 2, "serving_conversion_changed"],
  ] as const) {
    const original = database
      .prepare(`SELECT ${field} AS value FROM pantry_bindings`)
      .get() as { value: string | number };
    const update = database.prepare(`UPDATE pantry_bindings SET ${field} = ?`);
    update.run(value);
    await expectStale(reason);
    assert.throws(
      () =>
        service.saveMapping(userId, {
          ...storeInput,
          key: { ...storeKey, productId: `test-${field}` },
        }),
      { code: reason },
    );
    update.run(original.value);
  }
  for (const field of ["product_id", "qu_id", "amount"]) {
    const before = row[field];
    row[field] = 99;
    await expectStale("barcode_changed");
    row[field] = before;
  }

  const rotate = database.prepare("UPDATE grocery_restore_nonce SET nonce = ?");
  const { nonce } = database
    .prepare("SELECT nonce FROM grocery_restore_nonce")
    .get() as { nonce: string };
  rotate.run("restored");
  await expectStale("generation_changed");
  assert.throws(() => service.saveMapping(userId, input), {
    code: "grocery_connection_changed",
  });
  rotate.run(nonce);

  fake.routes["/objects/product_barcodes"] = () =>
    Response.json({}, { status: 500 });
  await assert.rejects(service.lookupMapping(userId, equivalent), {
    code: "pantry_read_failed",
  });
  fake.routes["/objects/product_barcodes"] = [];
  assert.deepEqual(await service.lookupMapping(userId, equivalent), saved);
  const hold = fake.hold("/objects/product_barcodes");
  const pending = expectStale("generation_changed");
  await hold.reached;
  try {
    assert.equal(pantry.reset(userId, true).generation, 2);
  } finally {
    hold.release();
  }
  await pending;
  assert.throws(() => service.saveMapping(userId, input), {
    code: "grocery_connection_changed",
  });
  const count = database.prepare(
    "SELECT count(*) AS count FROM grocery_mappings",
  );
  assert.deepEqual(count.get(), { count: 0 });
});

test("grocery mappings save and look up on a file database", async (context) => {
  const { admin, database, propose, execute } = await runner(context);
  const userId = admin.user.id;
  const barcode = { code: "012345678905", amount: 1 };
  const requestMutationId = mutation(1);
  const { plan } = (await propose({ ...rice, barcode })).body;
  assert.equal(
    (await execute({ mutation_id: requestMutationId, plan })).body.request
      .state,
    "completed",
  );

  const directory = await mkdtemp(join(tmpdir(), "tare-mapping-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "tare.sqlite");
  await database.backup(path);
  const disk = openDatabase(path);
  context.after(disk.close);
  const forms: string[] = [];
  const fake = grocyFetch({
    "/objects/product_barcodes": ({ search }: { search: URLSearchParams }) => {
      forms.push(search.get("query[]") ?? "");
      return [];
    },
  });
  const service = createGroceryService({
    database: disk.database,
    config: grocy,
    ownerId: userId,
    clock,
    refresh: async () => {},
    client: createGroceryClient({
      config: grocy,
      ownerId: userId,
      fetch: fake.fetch,
    }),
    singleVariantVerified: (issuer, productId) =>
      issuer === "example-mart" && productId === "single-pack",
  });
  const key = { kind: "barcode", code: barcode.code } as const;
  const details = {
    requestMutationId,
    storeUnit: "pack",
    stockPerUnitMicros: 1_000_000,
    shelfLifeDays: null,
    packText: "",
  };
  const saved = service.saveMapping(userId, {
    ...details,
    key,
    barcodeAmount: 1,
  });
  assert.deepEqual(await service.lookupMapping(userId, key), saved);
  assert.deepEqual(
    forms,
    ["012345678905", "0012345678905", "00012345678905"].map(
      (code) => `barcode=${code}`,
    ),
  );
  const storeKey = {
    kind: "store",
    issuer: "example-mart",
    productId: "single-pack",
  } as const;
  const store = service.saveMapping(userId, {
    ...details,
    key: storeKey,
    packText: " ",
    barcodeAmount: null,
  });
  assert.deepEqual(
    await service.lookupMapping(userId, { ...storeKey, packText: "" }),
    store,
  );
});

function seedFreeze(
  database: import("better-sqlite3").Database,
  userId: number,
  runnerId: string,
  plan: ReturnType<typeof groceryPlan.parse>,
) {
  const now = clock.now().toISOString();
  const text = canonical(plan);
  database
    .prepare(`INSERT INTO grocery_orders VALUES
    (1, ?, 'instacart', 'example-order', NULL, NULL, 1, 'example', ?, ?)`)
    .run(userId, now, now);
  database
    .prepare(`INSERT INTO grocery_order_lines (id, order_id, source_line_id, name, issuer_product_id, barcode, pack_text, delivered_micros, purchased_date, state, revision, created_at, updated_at) VALUES
    (1, 1, 'example-line', 'Example rice', 'example-sku', NULL, '', 1000000, NULL, 'frozen', 2, ?, ?)`)
    .run(now, now);
  database
    .prepare(`INSERT INTO grocery_order_previews VALUES
    (1, 1, 1, '[]', 'example', '[]', '[]', ?, ?, 'consumed', ?)`)
    .run(plan.generation, plan.restore_nonce, now);
  database
    .prepare(`INSERT INTO grocery_freezes VALUES
    (1, ?, 1, 1, 1, 'example', ?, ?, 'frozen', ?)`)
    .run(userId, plan.generation, plan.restore_nonce, now);
  database
    .prepare("INSERT INTO grocery_freeze_plans VALUES (1, 1, ?, ?, ?)")
    .run(createHash("sha256").update(text).digest("hex"), text, runnerId);
  database.exec("INSERT INTO grocery_freeze_lines VALUES (1, 1, 1, 2)");
}

const reservedGrocery = { code: "grocery_reserved", status: 409 };

test("reserved grocery ids are refused at every public entry", async (context) => {
  const harness = await runner(context);
  const { admin, database, wired } = harness;
  const service = wired.grocery as GroceryService;
  const userId = admin.user.id;
  const agent = await mcpSession(context, harness, userId);
  const { plan } = (await harness.propose(rice)).body;
  const reserved = newRunnerId();
  const request = { mutation_id: reserved, plan };
  const decision = { mutation_id: mutation(1), request_mutation_id: reserved };
  const reverse = { mutation_id: reserved, request_mutation_id: mutation(1) };
  const proof = { number: 1, restore_nonce: plan.restore_nonce };
  const ordinary = { mutation_id: mutation(1), plan };
  const overlap = { ...ordinary, plan: { ...plan, overlaps: [reserved] } };
  const invalid = { code: "invalid_request" };
  for (const [name, call, input] of [
    ["execute_grocery", harness.execute, request],
    ["execute_grocery", harness.execute, overlap],
    ["adopt_grocery_step", harness.adopt, { ...decision, ...proof }],
    ["adopt_grocery_step", harness.adopt, { ...reverse, ...proof }],
    ["abandon_grocery", harness.abandon, decision],
    ["abandon_grocery", harness.abandon, reverse],
    ["read_grocery", harness.status, { mutation_id: reserved }],
  ] as const) {
    assert.deepEqual(await call(input), {
      status: 400,
      body: { error: invalid },
    });
    const result = await agent.callTool({ name, arguments: input });
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /MCP error -32602.*Invalid UUID/,
    );
  }
  const uppercase = { ...request, mutation_id: reserved.toUpperCase() };
  await assert.rejects(service.execute(userId, uppercase), reservedGrocery);
  await assert.rejects(service.status(userId, reserved), reservedGrocery);
  await assert.rejects(service.executeReserved(userId, ordinary), invalid);
  for (const input of [decision, reverse]) {
    await assert.rejects(
      service.adopt(userId, { ...input, ...proof }),
      reservedGrocery,
    );
    assert.throws(() => service.abandon(userId, input), reservedGrocery);
  }
  assert.equal(harness.posts(), 0);
  seedFreeze(database, userId, reserved, plan);
  const result = await service.executeReserved(userId, request);
  assert.equal(result.request?.state, "completed");
  const rows = database
    .prepare("SELECT decision, mutation_id FROM grocery_decisions")
    .all();
  const [bind] = rows as { decision: string; mutation_id: string }[];
  assert.equal(rows.length, 1);
  assert.equal(bind?.decision, "bind");
  assert.match(bind.mutation_id, runnerIdPattern);
  const replay = await service.executeReserved(userId, request);
  assert.equal(replay.request?.state, "completed");
});

test("migration 0065 rejects collisions in all three tables", async (context) => {
  for (const table of ["request", "decision", "batch"]) {
    const { admin, database, propose, grocyState, wired } =
      await runner(context);
    const userId = admin.user.id;
    const reserved = newRunnerId();
    const service = wired.grocery as GroceryService;
    const { plan } = (await propose(rice)).body;
    database
      .prepare("DELETE FROM schema_migrations WHERE name = ?")
      .run("0065_grocery_reserved_id_assertion.sql");
    if (table === "request") {
      grocyState.loseAdd = true;
      seedFreeze(database, userId, reserved, plan);
      await service.executeReserved(userId, { mutation_id: reserved, plan });
    } else if (table === "decision") {
      await service.execute(userId, { mutation_id: mutation(1), plan });
      database
        .prepare(
          "INSERT INTO grocery_decisions SELECT user_id, ?, ?, id, NULL, 'bind', 'completed', created_at FROM grocery_requests",
        )
        .run(reserved.toUpperCase(), "a".repeat(64));
    } else {
      database
        .prepare(
          "INSERT INTO grocery_batches (id, user_id, state, generation, restore_nonce) VALUES (1, ?, 'active', 1, ?)",
        )
        .run(userId, plan.restore_nonce);
      database.exec(
        "INSERT INTO grocery_batch_lines (batch_id, number, state) VALUES (1, 1, 'draft')",
      );
      database
        .prepare(
          "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (?, ?, 1, 1)",
        )
        .run(userId, reserved);
    }
    assert.throws(
      () => applyMigrations(database),
      /CHECK constraint failed: ok = 1/,
      table,
    );
  }
});

test("public status omits reserved requests while the store keeps them open", async (context) => {
  const harness = await runner(context);
  const { admin, database, propose, status, tables, grocyState, wired } =
    harness;
  seed(tables);
  const { plan } = (await propose(reuse)).body;
  const userId = admin.user.id;
  const service = wired.grocery as GroceryService;
  grocyState.loseAdd = true;
  const reserved = newRunnerId();
  seedFreeze(database, userId, reserved, plan);
  await service.executeReserved(userId, { mutation_id: reserved, plan });
  const blocked = {
    outcome: "blocked",
    plan: null,
    issues: [{ code: "reserved_overlap", id: null }],
  };
  const http = (await propose(reuse)).body;
  const agent = await mcpSession(context, harness, userId);
  assert.deepEqual((await status({})).body.open, []);
  const call = { name: "propose_grocery", arguments: reuse };
  const { structuredContent } = await agent.callTool(call);
  for (const body of [http, structuredContent]) {
    assert.partialDeepStrictEqual(groceryProposal.parse(body), blocked);
    assert.doesNotMatch(JSON.stringify(body), new RegExp(reserved));
  }
  const listing = await agent.callTool({ name: "read_grocery", arguments: {} });
  assert.deepEqual(groceryStatus.parse(listing.structuredContent).open, []);
  assert.equal(store.openGroceryCount(database), 1);
});

test("reserved requests refuse a recorded decision before replay", async (context) => {
  const { admin, database, propose, grocyState, wired } = await runner(context);
  const userId = admin.user.id;
  const { plan } = (await propose(rice)).body;
  const service = wired.grocery as GroceryService;
  const reserved = newRunnerId();
  grocyState.loseAdd = true;
  seedFreeze(database, userId, reserved, plan);
  await service.executeReserved(userId, { mutation_id: reserved, plan });
  const found = store.readGrocery(database, userId, reserved);
  assert.ok(found);
  const { id: requestId } = found.request;
  const input = { userId, ownerId: userId, requestId, mutationId: mutation(1) };
  database
    .prepare(
      "INSERT INTO grocery_decisions SELECT user_id, ?, ?, id, NULL, 'bind', 'completed', created_at FROM grocery_requests WHERE id = ?",
    )
    .run(input.mutationId, "a".repeat(64), requestId);
  const restoreNonce = plan.restore_nonce;
  const proof = { object_id: 1 };
  const reservedDecision = { ...input, mutationId: reserved.toUpperCase() };
  for (const decision of [input, reservedDecision]) {
    const adopt = { ...decision, number: 1, restoreNonce, proof };
    assert.throws(
      () => store.abandonGrocery(database, decision, clock),
      reservedGrocery,
    );
    assert.throws(
      () => store.adoptGroceryStep(database, adopt, clock),
      reservedGrocery,
    );
  }

  const ordinary = {
    ...reuse,
    product: { create: { name: "Example oats" } },
    barcode: null,
  };
  const unit = { id: 10 };
  const { plan: ordinaryPlan } = (
    await propose({ ...ordinary, unit, location: unit })
  ).body;
  await service.execute(userId, {
    mutation_id: mutation(2),
    plan: ordinaryPlan,
  });
  const ordinaryRequest = store.readGrocery(database, userId, mutation(2));
  assert.ok(ordinaryRequest);
  const binding = {
    product_id: 11,
    stock_unit_id: 10,
    quantity_per_serving: 1,
  };
  const bind = { ...reservedDecision, restoreNonce, expected: null, binding };
  for (const requestId of [ordinaryRequest.request.id, -1]) {
    const decide = () =>
      store.bindGrocery(database, { ...bind, requestId }, clock);
    assert.throws(decide, reservedGrocery);
  }
});
test("startup recovers reserved claims and reserved requests do not crowd public results", async (context) => {
  const { admin, member, database, wired, status, fake, tables, propose } =
    await runner(context);
  seed(tables);
  const userId = admin.user.id;
  const service = wired.grocery as GroceryService;
  const { plan } = (await propose(reuse)).body;
  const id = newRunnerId();
  fake.routes["/objects/stock_log"] = new Response(null, { status: 503 });
  seedFreeze(database, userId, id, plan);
  await service.executeReserved(userId, { mutation_id: id, plan });
  const request = store.readGrocery(database, userId, id);
  assert.ok(request);
  const step = { request_id: request.request.id, number: 1 };
  const evidence = { product_id: 1, stock_log_max: 0 };
  assert.ok(store.claimGroceryStep(database, step, clock, evidence));
  recoverRequests(database, clock);
  const uncertain = { state: "uncertain", reason: "restarted" };
  const expected = { request: { state: "open" }, steps: [uncertain] };
  const recovered = store.readGrocery(database, userId, id);
  assert.partialDeepStrictEqual(recovered, expected);
  const abandon = { mutation_id: mutation(1), request_mutation_id: id };
  assert.throws(() => service.abandon(userId, abandon), reservedGrocery);
  const memberFood = (scope: Parameters<typeof insertOwnedFood>[0]) =>
    insertOwnedFood(scope, member.user.id, ownedFoodValues(rice.food.create));
  const food = writeTransaction(database, memberFood);
  const clone =
    database.prepare(`INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username,
      restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
    SELECT ?, ?, plan_hash, plan, generation, url, username, restore_nonce,
      coalesce(?, food_id), food_fingerprint, state, created_at, updated_at
    FROM grocery_requests WHERE id = 1`);
  for (let index = 1; index < 100; index++)
    clone.run(userId, newRunnerId(), null);
  const mutation_id = mutation(1);
  clone.run(member.user.id, mutation_id, food.id);
  const { body } = await status({ mutation_id });
  assert.deepEqual(body.open, [{ mutation_id, state: "open" }]);
  assert.equal(body.request.mutation_id, mutation_id);
  assert.equal(store.openGroceryCount(database), 101);
  const reset = () => (wired.pantry as PantryService).reset(userId, true);
  assert.throws(reset, { code: "pantry_requests_unresolved" });
});
