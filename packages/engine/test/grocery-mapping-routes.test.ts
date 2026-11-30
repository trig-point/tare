import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { AuthEnv } from "../src/auth/middleware.ts";
import { writeTransaction } from "../src/db.ts";
import { mappingOperations } from "../src/grocery/mapping-operations.ts";
import {
  abandonGrocery,
  currentNonce,
  insertGroceryRequest,
} from "../src/grocery/store.ts";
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
  clock,
  mappingHarness,
  raw,
  scan,
  storeKey,
} from "./support/grocery-mappings.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json } from "./support/pantry-fake.ts";

const root = "/api/pantry/groceries/mappings";
for (const mode of ["access", "fallback"] as const) {
  test(`mapping routes admit only browser owners in ${mode}`, async (context) => {
    const { app, database, admin, member, userId, complete, grocery } =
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
      if (suffix) equal((await json(admin, root + suffix, body)).status, 200);
    }
    for (const [suffix, key, key_state] of [
      ["ignore", raw, "ignored"],
      ["unignore", canonical, "active"],
    ] as const) {
      const body = { key, ...(key === raw ? { barcode_format: "upc_e" } : {}) };
      for (const _attempt of [1, 2]) {
        deepEqual(await json(admin, `${root}/${suffix}`, body), {
          status: 200,
          body: { key_state },
        });
      }
      const expected = key_state === "ignored" ? "ignored" : "unmapped";
      equal((await grocery.decideLine(userId, [canonical])).kind, expected);
    }
    equal((await grocery.decideLine(userId, [scan])).kind, "mapped");
  });
}

test("mapping route registry and grocery egress block sensitive responses", async (context) => {
  equal(mappingOperations.length, 3);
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
    const app = new Hono<AuthEnv>();
    app.use("*", pantryEgress(grocy));
    app.post(operation.path, (context) => context.json({ value: grocy.url }));
    const response = await app.request(operation.path, { method: "POST" });
    equal(response.status, 503);
    equal((await response.json()).error.code, "pantry_response_withheld");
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
  const wrongWidth = await json(admin, root, { ...input, key: canonical });
  equal(wrongWidth.body.error.code, "mapping_invalid");
  equal((await json(admin, root, input)).status, 200);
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
  const replay = { ...input, key: canonical, barcode_format: undefined };
  equal((await json(admin, root, replay)).body.error.code, "mapping_conflict");
});

test("replaced reset clears mapping and ignore rows only after blockers pass", async (context) => {
  const { admin, database, complete, grocery, pantry, userId } =
    await mappingHarness(context);
  const input = await complete();
  const mapping = grocery.saveMapping(userId, input);
  grocery.ignoreKey(userId, storeKey);
  const state = () =>
    database
      .prepare(`SELECT generation,
    (SELECT count(*) FROM grocery_mappings) AS mapped,
    (SELECT count(*) FROM grocery_ignored_keys) AS ignored FROM pantry_connection`)
      .get();
  const reset = () =>
    json(admin, "/api/pantry/connection/reset", { replaced: true });
  deepEqual(state(), { generation: 1, mapped: 1, ignored: 1 });
  const { request } = writeTransaction(database, (scope) =>
    insertGroceryRequest(
      scope,
      {
        ownerId: userId,
        userId,
        mutationId: randomUUID(),
        plan: "{}",
        restoreNonce: currentNonce(database),
        steps: ["stock_add"],
        food: { food_id: mapping.foodId },
      },
      clock,
    ),
  );
  equal((await reset()).status, 409);
  deepEqual(state(), { generation: 1, mapped: 1, ignored: 1 });
  abandonGrocery(
    database,
    {
      ownerId: userId,
      userId,
      requestId: request.id,
      mutationId: randomUUID(),
    },
    clock,
  );
  const deciding = grocery.decideLine(userId, [canonical]);
  equal(pantry.reset(userId, true).generation, 2);
  deepEqual(await deciding, {
    kind: "held",
    reason: "stale",
    staleReason: "generation_changed",
  });
  deepEqual(state(), { generation: 2, mapped: 0, ignored: 0 });
  deepEqual(database.pragma("foreign_key_check"), []);
  equal((await grocery.lookupMapping(userId, scan)).kind, "missing");
  throws(() => grocery.saveMapping(userId, input), {
    code: "grocery_connection_changed",
  });
});
