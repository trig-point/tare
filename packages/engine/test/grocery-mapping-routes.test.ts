import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { Hono } from "hono";
import { mappingOperations } from "../src/grocery/mapping-operations.ts";
import {
  agentOperations,
  agentOperationsFor,
  operations,
} from "../src/operations/index.ts";
import {
  isGroceryOperation,
  isPantryOperation,
  pantryEgress,
} from "../src/pantry/egress.ts";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import { assertionHeader, issuedAt, signAccessToken } from "./auth-support.ts";
import {
  canonical,
  mappingHarness,
  raw,
  storeKey,
} from "./support/grocery-mappings.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";

const root = "/api/pantry/groceries/mappings";
for (const mode of ["access", "fallback"] as const) {
  test(`mapping routes admit only browser owners in ${mode}`, async (context) => {
    const { app, database, admin, member, userId, complete } =
      await mappingHarness(context, mode);
    const input = await complete();
    const client_id = "example-agent";
    if (mode === "access")
      insertAgentToken(database, {
        client_id,
        user_id: userId,
        name: "Example agent",
        created_at: issuedAt.toISOString(),
      });
    const agent =
      mode === "access" &&
      (await signAccessToken({ sub: "", common_name: client_id }));
    for (const [suffix, body] of [
      ["", input],
      ["/ignore", { key: storeKey }],
      ["/unignore", { key: storeKey }],
    ] as const) {
      equal((await json(member, root + suffix, body)).status, 403);
      if (agent) {
        const response = await app.request(root + suffix, {
          method: "POST",
          headers: assertionHeader(agent),
          body: JSON.stringify({ ...body, key: raw, barcode_format: "upc_e" }),
        });
        equal(response.status, 403);
      }
      const invalid = await json(admin, root + suffix, {
        ...body,
        barcode_format: "upc_e",
      });
      equal(invalid.status, 400);
      equal(invalid.body.error.code, "mapping_invalid");
      equal((await json(admin, root + suffix, body)).status, 200);
    }
  });
}

test("ignore and unignore round-trip across equivalent barcode forms", async (context) => {
  const { admin, grocery, userId } = await mappingHarness(context);
  for (const suffix of ["ignore", "unignore"]) {
    const ignoring = suffix === "ignore";
    const body = ignoring
      ? { key: raw, barcode_format: "upc_e" }
      : { key: canonical };
    const expected = {
      status: 200,
      body: { key_state: ignoring ? "ignored" : "active" },
    };
    for (const _attempt of [1, 2])
      deepEqual(await json(admin, `${root}/${suffix}`, body), expected);
    equal(
      (await grocery.decideLine(userId, [canonical])).kind,
      ignoring ? "ignored" : "unmapped",
    );
  }
});

test("mapping route registry and grocery egress block sensitive responses", async (context) => {
  const { admin, complete } = await mappingHarness(context);
  const input = await complete();
  const unsafe = { ...input, packText: grocy.apiKey };
  equal((await json(admin, root, unsafe)).status, 503);
  for (const operation of mappingOperations) {
    ok(operations.some(({ name }) => name === operation.name));
    equal(operation.callerClass, "browser");
    for (const inventory of [
      agentOperations,
      agentOperationsFor("access"),
      agentOperationsFor("fallback"),
    ])
      ok(!inventory.some(({ name }) => name === operation.name));
    ok(isPantryOperation(operation.name));
    ok(isGroceryOperation(operation.name));
    if (operation.path === root) continue;
    const app = new Hono();
    app.use("*", pantryEgress(grocy));
    app.post(operation.path, (context) => context.json({ value: grocy.url }));
    equal((await app.request(operation.path, { method: "POST" })).status, 503);
  }
});

test("browser save on barcode reuse retains UPC-E drift evidence", async (context) => {
  const { admin, complete, grocery, userId, barcodeRows } =
    await mappingHarness(context);
  const input = {
    ...(await complete()),
    key: raw,
    barcodeAmount: 1,
    barcode_format: "upc_e",
  };
  equal((await json(admin, root, input)).status, 200);
  const planned = await complete({ code: raw.code, amount: 2 });
  deepEqual(
    await json(admin, root, {
      ...input,
      requestMutationId: planned.requestMutationId,
    }),
    {
      status: 409,
      body: { error: { code: "mapping_barcode_amount" } },
    },
  );
  barcodeRows.push({
    id: 12,
    barcode: raw.code,
    product_id: 2,
    qu_id: 4,
    amount: 1,
  });
  deepEqual(await grocery.decideLine(userId, [canonical]), {
    kind: "held",
    reason: "stale",
    staleReason: "barcode_changed",
  });
});

test("replaced reset clears mapping and ignore rows and advances generation", async (context) => {
  const { admin, database, complete, grocery, userId } =
    await mappingHarness(context);
  const input = await complete();
  grocery.saveMapping(userId, input);
  grocery.ignoreKey(userId, storeKey);
  const state = () =>
    database
      .prepare(`SELECT generation,
    (SELECT count(*) FROM grocery_mappings) AS mapped,
    (SELECT count(*) FROM grocery_ignored_keys) AS ignored FROM pantry_connection`)
      .get();
  deepEqual(state(), { generation: 1, mapped: 1, ignored: 1 });
  equal(
    (await json(admin, "/api/pantry/connection/reset", { replaced: true }))
      .status,
    200,
  );
  deepEqual(state(), { generation: 2, mapped: 0, ignored: 0 });
  deepEqual(database.pragma("foreign_key_check"), []);
  throws(() => grocery.saveMapping(userId, input), {
    code: "grocery_connection_changed",
  });
});
