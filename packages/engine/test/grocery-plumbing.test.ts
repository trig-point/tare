import assert from "node:assert/strict";
import { createServer } from "node:http";
import { findFood } from "../src/days/find-food.ts";
import { groceryBarcode } from "../src/grocery/barcode.ts";
import { groceryPlan, legacyGroceryPlan } from "../src/grocery/proposal.ts";
import { createGrocyClient } from "../src/grocy/client.ts";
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
    encodeURIComponent(key).replace("%5C", "%5c"),
    encodeURIComponent("http://PANTRY-BOX:8080"),
    "http://PANTRY-BOX:8080",
    "//pantry-box",
    "pantry-box:8080",
    ...secrets,
  ])
    assert.equal(unsafe(text), true, text);
  assert.equal(createEgressPredicate(undefined, [], [""])(key), false);
  assert.equal(unsafe("pantry-box"), false);
  assert.equal(createEgressPredicate("x")("x"), true);
});
test("vendor redirects and oversized bodies are refused over HTTP", async (context) => {
  let reply = "";
  let targetHits = 0;
  const server = createServer((request, response) => {
    if (request.url === "/target") targetHits++;
    if (!reply && request.url !== "/target")
      response.writeHead(302, { Location: "/target" }).end();
    else response.end(reply);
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
  const offSearch = () => off.searchName("Example", null, options);
  const usdaSearch = () => usda.search("Example", options);
  const read = () => Promise.all([offSearch(), usdaSearch()]);
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "http", httpStatus: 302 },
    { status: "error", reason: "http", statusCode: 302 },
  ]);
  assert.equal(targetHits, 0);
  const padding = "x".repeat(1_000_001);
  reply = JSON.stringify({ foods: [], products: [], padding });
  assert.deepEqual(await read(), [
    { status: "unavailable", reason: "invalid_response" },
    { status: "error", reason: "invalid_response" },
  ]);
  reply = '\uFEFF{"foods":[]}';
  assert.equal((await usdaSearch()).status, "ok");
  assert.deepEqual(vendorCalls, { off: 2, usda: 3 });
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
test("vendor egress checks encoded caller input and Grocy write bodies", async () => {
  const route = "/objects/locations";
  const { fetch, calls } = grocyFetch({ [route]: [] });
  const deps = { config: grocy, ownerId: 1, fetch };
  const grocery = createGroceryClient(deps);
  const locators = grocyLocators(grocy.url);
  const guard = { unsafeEgress: createEgressPredicate(grocy.apiKey, locators) };
  const secret = "fixture/secret";
  const unsafeEgress = (text: string) => text.includes(secret);
  const blocked = await createGrocyClient(deps).barcode(1, secret, {
    unsafeEgress,
  });
  assert.deepEqual(blocked, { status: "failed", reason: "invalid_input" });
  const usda = createUsdaAdapter({ usdaApiKey: "fixture" }, { fetch });
  const refused = { status: "error", reason: "invalid_request" };
  for (const text of [grocy.url, `%oops${secret}`]) {
    const query = encodeURIComponent(text).replace("%25oops", "%oops");
    const unsafeEgress = (payload: string) => payload.includes(text);
    assert.deepEqual(await usda.search(query, { unsafeEgress }), refused);
  }
  const write = await grocery.createLocation(1, { name: grocy.apiKey }, guard);
  assert.deepEqual(write, { status: "not_sent", reason: "invalid_input" });
  assert.equal(
    (await grocery.locationNamed(1, "Example", guard))?.status,
    "ok",
  );
  assert.deepEqual(calls, [route]);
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
  const foodNutrients = [{ nutrientId: 1008, value: 120, unitName: "KCAL" }];
  const food = {
    dataType: "Foundation",
    fdcId: 1,
    description: "Example",
    gtinUpc: upca,
    foodNutrients,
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
  for (const kcal of [10, 20]) insert.run(admin.id, kcal);
  const result = findFood(database, admin.id, { name: "Example" }, options);
  assert.deepEqual(result, { result: "ambiguous", foods: [] });
  const local = collected.pop();
  assert.ok(local?.kind === "local");
  const kinds = local.ambiguous.map(({ reference }) => reference.kind);
  assert.deepEqual(kinds, ["food", "food"]);
});
test("only trusted UPC-E expands and legacy plans keep the same barcode JSON", () => {
  const raw = { code: upce, amount: 1 };
  assert.deepEqual(groceryBarcode(upce, "ean_8").forms, [upce]);
  const { barcode } = legacyGroceryPlan.shape;
  const encoded = JSON.stringify(groceryPlan.shape.barcode.parse(raw));
  assert.equal(encoded, JSON.stringify(barcode.parse(raw)));
});
