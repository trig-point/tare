import assert from "node:assert/strict";
import { createServer } from "node:http";
import { findFood } from "../src/days/find-food.ts";
import { groceryBarcode } from "../src/grocery/barcode.ts";
import { groceryPlan, legacyGroceryPlan } from "../src/grocery/flow.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { lookupBarcode } from "../src/lookup/index.ts";
import type { OperationOptions } from "../src/operations/registry.ts";
import { createEgressPredicate, grocyLocators } from "../src/pantry/egress.ts";
import { createOffAdapter } from "../src/sources/off.ts";
import { createUsdaAdapter } from "../src/sources/usda.ts";
import { fixture } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy } from "./support/pantry-fake.ts";

const userAgent = "Tare/1.0 (support@example.com)";
const upce = "04252614";
const upca = "042100005264";

test("egress finds escaped secrets and locators without treating missing keys as secrets", () => {
  const key = 'fixture-"\\key';
  const unsafe = createEgressPredicate(
    key,
    grocyLocators("http://pantry-box:8080"),
    [undefined, "", "agent-fixture", "vision-fixture", "usda-fixture"],
  );
  for (const text of [
    key,
    JSON.stringify(key),
    JSON.stringify(JSON.stringify(key)),
    "http://PANTRY-BOX:8080",
    "//pantry-box",
    "pantry-box:8080",
    "agent-fixture",
    "vision-fixture",
    "usda-fixture",
  ])
    assert.equal(unsafe(text), true, text);
  assert.equal(createEgressPredicate(undefined, [], [""])(key), false);
  assert.equal(unsafe("pantry-box"), false);
});

test("vendor redirects and oversized bodies are refused over HTTP", async (context) => {
  let mode: "redirect" | "overrun" = "redirect";
  let targetHits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/target") targetHits++;
    if (mode === "redirect" && request.url !== "/target")
      response.writeHead(302, { Location: "/target" }).end();
    else
      response.end(
        JSON.stringify({
          foods: [],
          products: [],
          padding: "x".repeat(1_000_001),
        }),
      );
  });
  context.after(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const request: typeof fetch = (url, init) =>
    fetch(
      new URL(
        new URL(String(url)).pathname,
        `http://127.0.0.1:${address.port}`,
      ),
      init,
    );
  const off = createOffAdapter({ userAgent, fetch: request });
  const usda = createUsdaAdapter({ usdaApiKey: "fixture" }, { fetch: request });
  const vendorCalls: NonNullable<OperationOptions["vendorCalls"]> = {};
  const read = () =>
    Promise.all([
      off.searchName("Example", null, { vendorCalls }),
      usda.search("Example", { vendorCalls }),
    ]);
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "http", httpStatus: 302 },
    { status: "error", reason: "http", statusCode: 302 },
  ]);
  assert.equal(targetHits, 0);
  mode = "overrun";
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "invalid_response" },
    { status: "error", reason: "invalid_response" },
  ]);
  assert.deepEqual(vendorCalls, { off: 2, usda: 2 });
});

test("OFF abort and egress refusal leave the search limiter untouched", async () => {
  const off = createOffAdapter({
    userAgent,
    fetch: async () => Response.json({ products: [] }),
  });
  const signal = AbortSignal.abort();
  await assert.rejects(off.searchName("Example", null, { signal }), {
    name: "AbortError",
  });
  const calls = { off: 0 };
  const unsafeEgress = createEgressPredicate(undefined, [], ["fixture secret"]);
  assert.equal(
    (
      await off.searchName("fixture secret", null, {
        unsafeEgress,
        vendorCalls: calls,
      })
    ).status,
    "unavailable",
  );
  assert.equal(calls.off, 0);
  for (const result of await Promise.all(
    Array.from({ length: 10 }, () => off.searchName("Example")),
  ))
    assert.equal(result.status, "ok");
});

test("Grocy read cancellation reaches fetch and an interrupted write is uncertain", async () => {
  for (const write of [false, true]) {
    const abort = new AbortController();
    const vendorCalls = { grocy: 0 };
    let fetchAborted: boolean | undefined;
    const client = createGroceryClient({
      config: grocy,
      ownerId: 1,
      fetch: async (_url, init) => {
        abort.abort();
        fetchAborted = init?.signal?.aborted;
        return write
          ? Response.json({ created_object_id: "1" })
          : Response.json([]);
      },
    });
    const result = write
      ? await client.createLocation(
          1,
          { name: "Example" },
          { signal: abort.signal, vendorCalls },
        )
      : await client.locationNamed(1, "Example", {
          signal: abort.signal,
          vendorCalls,
        });
    assert.deepEqual(result, {
      status: write ? "uncertain" : "failed",
      reason: "transport",
    });
    assert.equal(fetchAborted, !write);
    assert.deepEqual(vendorCalls, { grocy: 1 });
  }
});

test("lookup collectors preserve rejections and the winning ambiguous candidates", async (context) => {
  const { database, admin } = fixture(context);
  const collected: Parameters<
    NonNullable<OperationOptions["collectLookup"]>
  >[0][] = [];
  const collectLookup: OperationOptions["collectLookup"] = (details) =>
    collected.push(details);
  const food = {
    dataType: "Foundation",
    fdcId: 1,
    description: "Example",
    gtinUpc: upca,
    foodNutrients: [{ nutrientId: 1008, value: 120, unitName: "KCAL" }],
  };
  const usda = createUsdaAdapter(
    { usdaApiKey: "fixture" },
    {
      fetch: async () =>
        Response.json({ foods: [food, {}, { ...food, fdcId: 2 }] }),
    },
  );
  const online = await lookupBarcode(
    database,
    { usda, off: createOffAdapter({}) },
    upca,
    { collectLookup },
  );
  assert.equal(online.result, "ambiguous");
  assert.deepEqual(collected.pop(), {
    kind: "online",
    rejected: 1,
    ambiguous: online.foods,
  });
  const insert = database.prepare(
    "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, 'Example', 100, 'g', ?, 'label')",
  );
  insert.run(admin.id, 10);
  insert.run(admin.id, 20);
  assert.deepEqual(
    findFood(database, admin.id, { name: "Example" }, { collectLookup }),
    { result: "ambiguous", foods: [] },
  );
  const local = collected.pop();
  assert.ok(local?.kind === "local");
  assert.deepEqual(
    local?.ambiguous.map(({ reference }) => reference.kind),
    ["food", "food"],
  );
});

test("only trusted UPC-E expands and legacy plans keep the same barcode JSON", () => {
  const raw = { code: upce, amount: 1 };
  const planBarcode = groceryPlan.shape.barcode;
  assert.deepEqual(groceryBarcode(upce, "ean_8").forms, [upce]);
  assert.equal(
    groceryBarcode(upce, "upc_e").identity,
    groceryBarcode(upca).identity,
  );
  assert.ok(groceryBarcode(upce, "upc_e").forms.includes(`0${upca}`));
  assert.equal(
    JSON.stringify(planBarcode.parse(raw)),
    JSON.stringify(legacyGroceryPlan.shape.barcode.parse(raw)),
  );
  assert.equal(
    legacyGroceryPlan.shape.barcode.safeParse({ ...raw, format: "upc_e" })
      .success,
    false,
  );
});
