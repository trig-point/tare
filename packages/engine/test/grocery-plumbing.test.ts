import assert from "node:assert/strict";
import { createServer } from "node:http";
import { z } from "zod";
import { findFood } from "../src/days/find-food.ts";
import { groceryBarcode } from "../src/grocery/barcode.ts";
import { groceryPlan, legacyGroceryPlan } from "../src/grocery/flow.ts";
import { createGrocyTransport } from "../src/grocy/client.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import { lookupBarcode } from "../src/lookup/index.ts";
import type { OperationOptions } from "../src/operations/registry.ts";
import { createEgressPredicate, grocyLocators } from "../src/pantry/egress.ts";
import { createOffAdapter } from "../src/sources/off.ts";
import { createUsdaAdapter } from "../src/sources/usda.ts";
import { fixture } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, grocyFetch } from "./support/pantry-fake.ts";

const userAgent = "Tare/1.0 (support@example.com)";
const upce = "04252614";
const upca = "042100005264";
type LookupDetails = Parameters<
  NonNullable<OperationOptions["collectLookup"]>
>[0];
test("egress finds escaped secrets and locators without treating missing keys as secrets", () => {
  const key = 'fixture-"\\key';
  const secrets = ["agent-fixture", "vision-fixture", "usda-fixture"];
  const locators = grocyLocators("http://pantry-box:8080");
  const unsafe = createEgressPredicate(key, locators, secrets);
  const escaped = JSON.stringify(key);
  for (const text of [
    key,
    escaped,
    JSON.stringify(escaped),
    "http://PANTRY-BOX:8080",
    "//pantry-box",
    "pantry-box:8080",
    ...secrets,
  ])
    assert.equal(unsafe(text), true, text);
  assert.equal(createEgressPredicate(undefined, [], [""])(key), false);
  assert.equal(unsafe("pantry-box"), false);
});
test("vendor redirects and oversized bodies are refused over HTTP", async (context) => {
  let redirect = true;
  let targetHits = 0;
  const padding = "x".repeat(1_000_001);
  const server = createServer((request, response) => {
    if (request.url === "/target") targetHits++;
    if (redirect && request.url !== "/target")
      response.writeHead(302, { Location: "/target" }).end();
    else response.end(JSON.stringify({ foods: [], products: [], padding }));
  });
  context.after(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const request: typeof fetch = (url, init) =>
    fetch(new URL(new URL(String(url)).pathname, origin), init);
  const off = createOffAdapter({ userAgent, fetch: request });
  const usda = createUsdaAdapter({ usdaApiKey: "fixture" }, { fetch: request });
  const vendorCalls = {};
  const options = { vendorCalls };
  const read = () =>
    Promise.all([
      off.searchName("Example", null, options),
      usda.search("Example", options),
    ]);
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "http", httpStatus: 302 },
    { status: "error", reason: "http", statusCode: 302 },
  ]);
  assert.equal(targetHits, 0);
  redirect = false;
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "invalid_response" },
    { status: "error", reason: "invalid_response" },
  ]);
  assert.deepEqual(vendorCalls, { off: 2, usda: 2 });
});
test("OFF abort and egress refusal leave the search limiter untouched", async () => {
  const fetch = async () => Response.json({ products: [] });
  const off = createOffAdapter({ userAgent, fetch });
  const signal = AbortSignal.abort();
  const aborted = off.searchName("Example", null, { signal });
  await assert.rejects(aborted, { name: "AbortError" });
  const vendorCalls = { off: 0 };
  const secret = "fixture secret";
  const unsafeEgress = createEgressPredicate(secret);
  const options = { unsafeEgress, vendorCalls };
  const blocked = await off.searchName(secret, null, options);
  assert.equal(blocked.status, "unavailable");
  assert.equal(vendorCalls.off, 0);
  for (let count = 0; count < 10; count++)
    assert.equal((await off.searchName("Example")).status, "ok");
});
test("Grocy egress checks decoded paths and queries and write bodies", async () => {
  const { fetch, calls } = grocyFetch({ "/ordinary": [] });
  const request = createGrocyTransport({ config: grocy, ownerId: 1, fetch });
  const locators = grocyLocators(grocy.url);
  const extra = ["/%XX/watch"];
  const unsafeEgress = createEgressPredicate("fixture", locators, extra);
  const schema = z.array(z.unknown());
  const write = { body: { name: grocy.url }, refused: new Set<string>() };
  const call = (path: string, payload?: typeof write) =>
    request(1, path, schema, true, payload, { unsafeEgress });
  const failed = { status: "failed", reason: "invalid_input" };
  for (const path of ["/%XX/%77atch", "/?%66ixture=yes", "/?name=%66ixture"])
    assert.deepEqual(await call(path), failed);
  assert.deepEqual(await call("/ordinary", write), {
    ...failed,
    status: "not_sent",
  });
  assert.deepEqual(await call("/ordinary"), { status: "ok", value: [] });
  assert.deepEqual(calls, ["/ordinary"]);
});
test("Grocy read cancellation reaches fetch and an interrupted write is uncertain", async () => {
  for (const write of [false, true]) {
    const abort = new AbortController();
    const vendorCalls = { grocy: 0 };
    let fetchAborted: boolean | undefined;
    const respond = ({ signal }: { signal?: AbortSignal | null }) => {
      abort.abort();
      fetchAborted = signal?.aborted;
      return write ? { created_object_id: "1" } : [];
    };
    const { fetch } = grocyFetch({ "/objects/locations": respond });
    const client = createGroceryClient({ config: grocy, ownerId: 1, fetch });
    const options = { signal: abort.signal, vendorCalls };
    const result = write
      ? await client.createLocation(1, { name: "Example" }, options)
      : await client.locationNamed(1, "Example", options);
    const status = write ? "uncertain" : "failed";
    assert.deepEqual(result, { status, reason: "transport" });
    assert.equal(fetchAborted, !write);
    assert.deepEqual(vendorCalls, { grocy: 1 });
  }
});
test("lookup collectors preserve rejections and the winning ambiguous candidates", async (context) => {
  const { database, admin } = fixture(context);
  const collect = (details: LookupDetails) => collected.push(details);
  const collected: LookupDetails[] = [];
  const food = {
    dataType: "Foundation",
    fdcId: 1,
    description: "Example",
    gtinUpc: upca,
    foodNutrients: [{ nutrientId: 1008, value: 120, unitName: "KCAL" }],
  };
  const foods = [food, {}, { ...food, fdcId: 2 }];
  const fetch = async () => Response.json({ foods });
  const usda = createUsdaAdapter({ usdaApiKey: "fixture" }, { fetch });
  const adapters = { usda, off: createOffAdapter({}) };
  const options = { collectLookup: collect };
  const online = await lookupBarcode(database, adapters, upca, options);
  assert.equal(online.result, "ambiguous");
  const ambiguous = online.foods;
  assert.deepEqual(collected.pop(), { kind: "online", rejected: 1, ambiguous });
  const insert = database.prepare(
    "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, 'Example', 100, 'g', ?, 'label')",
  );
  insert.run(admin.id, 10);
  insert.run(admin.id, 20);
  const result = findFood(database, admin.id, { name: "Example" }, options);
  assert.deepEqual(result, { result: "ambiguous", foods: [] });
  const local = collected.pop();
  assert.ok(local?.kind === "local");
  assert.equal(local.ambiguous.length, 2);
  assert.ok(
    local.ambiguous.every(({ reference }) => reference.kind === "food"),
  );
});
test("only trusted UPC-E expands and legacy plans keep the same barcode JSON", () => {
  const raw = { code: upce, amount: 1 };
  const { barcode } = legacyGroceryPlan.shape;
  assert.deepEqual(groceryBarcode(upce, "ean_8").forms, [upce]);
  const encoded = JSON.stringify(groceryPlan.shape.barcode.parse(raw));
  assert.equal(encoded, JSON.stringify(barcode.parse(raw)));
});
