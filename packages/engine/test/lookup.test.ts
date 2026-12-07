import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyPassword } from "../src/auth/password.ts";
import { loadConfig } from "../src/config.ts";
import {
  lookupBarcode,
  type OnlineLookupResult,
  searchOnline,
} from "../src/lookup/index.ts";
import { lookupOperations } from "../src/lookup/operations.ts";
import { executeOperation } from "../src/operations/registry.ts";
import { selectSourceFood } from "../src/queries/select-source-food.ts";
import { createOffAdapter, type OffProduct } from "../src/sources/off.ts";
import { createUsdaAdapter, type UsdaFood } from "../src/sources/usda.ts";
import {
  accessConfig,
  cookie,
  dummyHash,
  fixture,
  issuedAt,
  requestedWith,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const upc = "828653282457";
const barcode = "3017624010701";
const cheddar: UsdaFood = {
  dataType: "Branded",
  fdcId: 2095236,
  description: "CHEDDAR CHEESE",
  brandName: "AMISH CLASSICS",
  gtinUpc: upc,
  servingSizeUnit: "g",
  foodNutrients: [{ nutrientId: 1008, value: 432, unitName: "KCAL" }],
};
const product: OffProduct = {
  code: barcode,
  product_name: "Nutella",
  brands: "Ferrero",
  nutrition_data_per: "100g",
  nutriments: { "energy-kcal_100g": 539, proteins_100g: 6.3 },
};
function peers(key = true) {
  const calls: string[] = [];
  const queries: (string | null)[] = [];
  let now = issuedAt;
  const bodies = {
    usda: { foods: [cheddar] } as unknown,
    off: { status: 1, product } as unknown,
  };
  const fetchResponse: typeof fetch = async (input) => {
    const source =
      new URL(String(input)).hostname === "api.nal.usda.gov" ? "usda" : "off";
    calls.push(source);
    if (source === "usda")
      queries.push(new URL(String(input)).searchParams.get("query"));
    return Response.json(bodies[source]);
  };
  const adapters = {
    usda: createUsdaAdapter(
      { usdaApiKey: key ? "fixture-key" : undefined },
      { fetch: fetchResponse, now: () => now },
    ),
    off: createOffAdapter({
      userAgent: "Tare/1.0 (support@example.com)",
      fetch: fetchResponse,
    }),
  };
  return {
    adapters,
    calls,
    queries,
    bodies,
    step: () => {
      now = new Date(now.getTime() + 1000);
    },
  };
}

test("USDA normalizes UPC and the shared cache serves both people without exposing owned foods", async (context) => {
  for (const mode of ["access", "fallback"] as const) {
    const setup = await twoUsers(context, mode);
    const peer = peers();
    const deps = {
      database: setup.database,
      config:
        mode === "access"
          ? accessConfig
          : loadConfig({ DATABASE_URL: ":memory:" }),
      clock: { now: () => issuedAt },
      dummyHash,
      verifyPassword,
      signInLimiter: { waiting: 0 },
      lookup: peer.adapters,
    };
    const [operation, searchOperation] = lookupOperations;
    assert.ok(operation && searchOperation);
    const run = async (person: typeof setup.admin, name?: string) =>
      (
        await executeOperation(
          name === undefined ? operation : searchOperation,
          name === undefined ? { barcode: `0${upc}` } : { name },
          {
            person: person.user,
            credential: mode === "access" ? "service" : "session",
          },
          deps,
        )
      ).body;
    setup.database
      .prepare(
        "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, ?, ?, ?)",
      )
      .run(setup.admin.user.id, "Example private meal", 123, "label");
    const first = (await run(setup.admin)) as OnlineLookupResult;
    assert.equal(first.result, "match");
    assert.deepEqual(peer.calls, ["usda"]);
    assert.equal(first.foods[0]?.barcode, `0${upc}`);
    assert.equal(first.foods[0]?.fiber_g, null);
    assert.deepEqual(first.sources, { usda: "ok", off: "not_called" });
    assert.deepEqual(peer.queries, [`${upc} 0${upc}`]);
    peer.step();
    const second = (await run(setup.member)) as typeof first;
    assert.deepEqual(second.foods, first.foods);
    assert.deepEqual(second.sources, { usda: "not_called", off: "not_called" });
    assert.deepEqual(peer.calls, ["usda"]);
    assert.equal(
      selectSourceFood(setup.database, {
        id: first.foods[0]?.source_food_id ?? 0,
      })?.fetched_at,
      issuedAt.toISOString(),
    );
    peer.bodies.usda = { foods: [] };
    peer.bodies.off = { products: [] };
    assert.equal(
      ((await run(setup.member, "Example private meal")) as OnlineLookupResult)
        .result,
      "no_match",
    );
  }
});

test("USDA precedes OFF and a similar-name search writes nothing", async (context) => {
  const setup = fixture(context);
  const peer = peers();
  assert.equal(
    (await lookupBarcode(setup.database, peer.adapters, barcode)).foods[0]
      ?.source,
    "off",
  );
  assert.deepEqual(peer.calls, ["usda", "off"]);
  peer.bodies.off = { products: [product] };
  const miss = await searchOnline(
    setup.database,
    peer.adapters,
    "Nutella Plant-Based",
  );
  assert.equal(miss.result, "no_match");
  assert.equal(miss.foods.length, 0);
  assert.deepEqual(peer.calls, ["usda", "off", "usda", "off"]);
  assert.equal(
    setup.database
      .prepare<[], { count: number }>(
        "SELECT count(*) AS count FROM source_foods",
      )
      .get()?.count,
    1,
  );
});

test("a cached ambiguous barcode returns the same candidates without a vendor call", async (context) => {
  const setup = fixture(context);
  const peer = peers();
  peer.bodies.usda = { foods: [cheddar, { ...cheddar, fdcId: 2095237 }] };
  const first = await lookupBarcode(setup.database, peer.adapters, upc);
  assert.equal(first.result, "ambiguous");
  assert.equal(first.foods.length, 2);
  const second = await lookupBarcode(setup.database, peer.adapters, upc);
  assert.deepEqual(second.foods, first.foods);
  assert.equal(second.result, "ambiguous");
  assert.deepEqual(peer.calls, ["usda"]);
});

test("a name search without a barcode keeps the cached barcode", async (context) => {
  const setup = fixture(context);
  const peer = peers();
  await lookupBarcode(setup.database, peer.adapters, upc);
  peer.bodies.usda = { foods: [{ ...cheddar, gtinUpc: null }] };
  await searchOnline(setup.database, peer.adapters, cheddar.description);
  await lookupBarcode(setup.database, peer.adapters, upc);
  assert.deepEqual(peer.calls, ["usda", "usda"]);
});

test("HTTP skips USDA without a key and migration backfills OFF", async (context) => {
  const peer = peers(false);
  const setup = fixture(context, { lookup: peer.adapters });
  const headers = { ...requestedWith, Cookie: cookie(await setup.signIn()) };
  const response = await setup.app.request("/api/lookup/barcode", {
    method: "POST",
    headers,
    body: JSON.stringify({ barcode }),
  });
  assert.equal(response.status, 200);
  const {
    foods: [choice],
    sources,
  } = await response.json();
  assert.deepEqual(sources, { usda: "skipped", off: "ok" });
  const logged = await setup.app.request("/api/intake", {
    method: "POST",
    headers,
    body: JSON.stringify({
      client_id: "barcode-choice",
      source_food_id: choice.source_food_id,
      servings: 1,
    }),
  });
  assert.equal(logged.status, 201);
  const { entry } = await logged.json();
  assert.equal(choice.eating_out_default, entry.eating_out === 1);
  assert.equal(choice.can_tag_eating_out, entry.can_tag_eating_out);
  assert.equal(choice.can_tag_eating_out, false);
  assert.deepEqual(peer.calls, ["off"]);
  const oversized = await setup.app.request("/api/lookup/search", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "x".repeat(9000) }),
  });
  assert.equal(oversized.status, 413);
  const longName = await setup.app.request("/api/lookup/search", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "x".repeat(201) }),
  });
  assert.equal(longName.status, 400);
  setup.database.exec(
    "DROP INDEX source_foods_barcode; ALTER TABLE source_foods DROP COLUMN barcode",
  );
  setup.database.exec(
    readFileSync(
      new URL("../migrations/0008_source_food_barcode.sql", import.meta.url),
      "utf8",
    ),
  );
  peer.calls.length = 0;
  assert.equal(
    (await lookupBarcode(setup.database, peer.adapters, barcode)).result,
    "match",
  );
  assert.deepEqual(peer.calls, []);
});

test("attaching a barcode is owner-scoped and the scan prefers it to cached sources", async (context) => {
  const code = "299123456782";
  const normalized = "0299123456782";
  const peer = peers();
  peer.bodies.usda = {
    foods: [
      {
        ...cheddar,
        gtinUpc: code,
        description: "Example spiced drink",
        brandName: "Example Mill",
      },
    ],
  };
  const { admin, member, database } = await twoUsers(context, "fallback", {
    lookup: peer.adapters,
  });
  const post = (person: typeof admin, path: string, body: object) =>
    person.request(path, { method: "POST", body: JSON.stringify(body) });
  const insert = database.prepare(
    "INSERT INTO foods (user_id, name, provenance) VALUES (?, ?, 'label')",
  );
  const first = Number(
    insert.run(admin.user.id, "Example shake").lastInsertRowid,
  );
  const second = Number(
    insert.run(admin.user.id, "Example water").lastInsertRowid,
  );
  const attach = (food_id: number, barcode: string, person = admin) =>
    post(person, "/api/foods/barcode", { food_id, barcode });
  const scan = (person: typeof admin) =>
    post(person, "/api/lookup/barcode", { barcode: code });
  assert.equal((await scan(admin)).status, 200);
  assert.deepEqual(peer.calls, ["usda"]);
  assert.equal((await attach(first, "", admin)).status, 400);
  assert.equal((await attach(first, code, member)).status, 404);
  assert.equal((await attach(first, code)).status, 200);
  assert.equal((await attach(first, normalized)).status, 200);
  const conflict = await attach(second, code);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "barcode_already_attached");
  const saved = await scan(admin);
  assert.equal(saved.status, 200);
  const body = await saved.json();
  assert.equal(body.foods[0].food_id, first);
  assert.deepEqual(body.sources, { usda: "not_called", off: "not_called" });
  assert.equal((await (await scan(member)).json()).foods[0].source, "usda");
  assert.deepEqual(peer.calls, ["usda"]);
});

test("new food from a scan attaches with the intake and rolls both back on conflict", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const barcode = "2001234567893";
  const send = (client_id: string, name: string) =>
    admin.request("/api/intake", {
      method: "POST",
      body: JSON.stringify({
        client_id,
        name,
        barcode,
        kcal: 120,
        serving_size: 1,
        serving_unit: "bottle",
        provenance: "label",
        source: "Package label",
      }),
    });
  const first = await send("scan-food-first", "Example drink");
  assert.equal(first.status, 201);
  const { entry } = await first.json();
  const match = await admin.request("/api/lookup/barcode", {
    method: "POST",
    body: JSON.stringify({ barcode }),
  });
  assert.equal(match.status, 200);
  const found = await match.json();
  assert.equal(found.result, "match");
  assert.equal(found.foods[0]?.food_id, entry.food_id);
  assert.equal((await send("scan-food-first", "Example drink")).status, 200);
  const conflict = await send("scan-food-second", "Example tonic");
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "barcode_already_attached");
  assert.deepEqual(database.prepare("SELECT name FROM foods").pluck().all(), [
    "Example drink",
  ]);
  assert.deepEqual(
    database.prepare("SELECT client_id FROM intake_entries").pluck().all(),
    ["scan-food-first"],
  );
});
