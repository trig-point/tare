import assert from "node:assert/strict";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.ts";
import * as orders from "../src/grocery/order-operations.ts";
import { agentOperationsFor } from "../src/operations/index.ts";
import { isGroceryOperation, isPantryOperation } from "../src/pantry/egress.ts";
import * as auth from "./auth-support.ts";
import * as data from "./support/grocery-order.ts";
import { test } from "./support/hang-ceiling.ts";
import { grocy, json, pantryHarness } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

const root = "/api/pantry/groceries/orders";
const paths = ["", "/amend", "/lines/ignore", "/lines/unignore"];
const change = {
  ...data.identity,
  expected_revision: 1,
  lines: [data.orderLine(0, "2")],
};
const line = {
  ...data.identity,
  expected_revision: 2,
  source_line_id: "line-0",
};
const bodies = [
  data.orderPayload,
  change,
  line,
  { ...line, expected_revision: 3 },
];
const result = async (...args: Parameters<typeof json>) => {
  const { status, body } = await json(...args);
  return body.error ? `${status} ${body.error.code}` : String(status);
};

test("DoorDash defaults to disabled and Instacart records by default", async (context) => {
  const { admin, database } = await pantryHarness(context);
  const orderRows = () =>
    database.prepare("SELECT issuer FROM grocery_orders").all();
  const doordash = { ...data.orderPayload, issuer: "doordash" };
  assert.equal(
    await result(admin, root, doordash),
    "409 grocery_issuer_disabled",
  );
  assert.deepEqual(orderRows(), []);
  const instacart = { ...data.orderPayload, issuer: "instacart" };
  assert.equal(await result(admin, root, instacart), "200");
  assert.deepEqual(
    orderRows().map((row) => ({ ...(row as object) })),
    [{ issuer: "instacart" }],
  );
});
test("browser routes refuse non-owners and admit their fallback owner session", async (context) => {
  const get = () => assert.fail("Unexpected pantry access");
  const unused = new Proxy({}, { get });
  const config = { ...loadConfig({ DATABASE_URL: ":memory:" }), grocy };
  const { admin, member } = await twoUsers(context, "fallback", {
    config,
    pantry: unused as never,
    stock: unused as never,
    groceryOrderIssuers: data.enabled,
  });
  for (const [index, suffix] of paths.entries()) {
    const path = root + suffix;
    assert.equal(await result(member, path, bodies[index]), "403 forbidden");
    assert.equal(await result(admin, path, bodies[index]), "200");
  }
});
test("browser routes report disabled Grocy", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const status = await result(admin, root, data.orderPayload);
  assert.equal(status, "503 pantry_disabled");
});
test("Access service credentials edit through HTTP and MCP, and cannot ignore", async (context) => {
  const setup = await pantryHarness(context, data.enabled);
  const { app, admin } = setup;
  const client = await auth.mcpSession(context, setup, admin.user.id);
  const actor = { sub: "", common_name: "example-agent" };
  const headers = auth.assertionHeader(await auth.signAccessToken(actor));
  const service = {
    ...admin,
    request: async (path: string, init?: RequestInit) =>
      app.request(path, { ...init, headers }),
  };
  for (const [index, suffix] of paths.entries()) {
    const status = await result(service, root + suffix, bodies[index]);
    assert.equal(status, index < 2 ? "200" : "403 forbidden");
  }
  const names = orders.groceryOrderOperations.map(({ name }) => name);
  for (const mode of ["access", "fallback"] as const) {
    const exposed = agentOperationsFor(mode).map(({ name }) => name);
    const matched = names.filter((name) => exposed.includes(name));
    assert.deepEqual(matched, [
      "record_grocery_order",
      "amend_grocery_order",
      "stage_grocery_setup",
      "list_grocery_order",
    ]);
  }
  for (const name of names)
    assert.ok(isGroceryOperation(name) && isPantryOperation(name));
  const record = "record_grocery_order";
  const amend = "amend_grocery_order";
  const edited = { ...change, expected_revision: 2 };
  const calls = [
    [record, data.orderPayload],
    [amend, edited],
  ] as const;
  for (const [name, args] of calls) {
    const replay = await client.callTool({ name, arguments: args });
    assert.partialDeepStrictEqual(replay.structuredContent, { repeat: true });
  }
  const lines = [{ ...data.orderLine(0), source_line_id: grocy.apiKey }];
  const poison = { ...data.orderPayload, source_order_id: "egress", lines };
  const withheld = await result(admin, root, poison);
  assert.equal(withheld, "503 pantry_response_withheld");
  assert.ok(client.transport instanceof StreamableHTTPClientTransport);
  const session = client.transport.sessionId;
  assert.ok(session);
  const params = { name: record, arguments: poison };
  const rpc = { jsonrpc: "2.0", id: 99, method: "tools/call", params };
  const response = await app.request("/mcp", {
    method: "POST",
    body: JSON.stringify(rpc),
    headers: {
      ...headers,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "mcp-session-id": session,
    },
  });
  assert.deepEqual([response.status, await response.text()], [200, ""]);
});
test("request bytes and line count are capped independently", async (context) => {
  const setup = await pantryHarness(context, data.enabled);
  const { admin } = setup;
  const client = await auth.mcpSession(context, setup, admin.user.id);
  const ascii = {
    name: "n".repeat(120),
    pack_text: "p".repeat(120),
    issuer_product_id: "s".repeat(128),
    barcode: "9".repeat(48),
  };
  const lines = Array.from({ length: 60 }, (_, index) => {
    const line = data.orderLine(index);
    return {
      ...line,
      ...ascii,
      source_line_id: line.source_line_id.padEnd(64, "x"),
    };
  });
  const body = { ...data.orderPayload, lines };
  assert.equal(await result(admin, root, body), "200", "HTTP 60 lines");
  const name = "record_grocery_order";
  const accepted = await client.callTool({ name, arguments: body });
  assert.partialDeepStrictEqual(accepted.structuredContent, { repeat: true });
  const crowded = [...lines, data.orderLine(60)];
  const countError = await result(admin, root, { ...body, lines: crowded });
  assert.equal(countError, "400 grocery_order_too_large");
  const calls = [
    [name, { ...body, lines: crowded }],
    ["amend_grocery_order", { ...change, lines: crowded }],
  ] as const;
  for (const [tool, args] of calls) {
    const reply = await client.callTool({ name: tool, arguments: args });
    const expected = JSON.stringify({
      error: { code: "grocery_order_too_large" },
    });
    assert.partialDeepStrictEqual(
      reply,
      {
        isError: true,
        content: [{ type: "text", text: expected }],
      },
      tool,
    );
  }
  const text = "\u0001".repeat(120);
  const fields = { name: text, pack_text: text, issuer_product_id: text };
  const large = lines.slice(0, 23).map((line) => ({ ...line, ...fields }));
  assert.equal(
    await result(admin, root, { ...body, lines: large }),
    "413 body_too_large",
  );
});

test("ill-formed source line ID is rejected before SQLite can replace it", async (context) => {
  const { admin } = await pantryHarness(context, data.enabled);
  const lines = [{ ...data.orderLine(0), source_line_id: "line-\ud800" }];
  const input = { ...data.orderPayload, lines };
  assert.equal(await result(admin, root, input), "400 invalid_request");
});

test("delivery outside the four-digit local year rolls back the order", async (context) => {
  const { admin, database } = await pantryHarness(context, data.enabled);
  const delivered_at = "0000-01-01T00:00:00+01:00";
  const input = { ...data.orderPayload, delivered_at };
  assert.equal(await result(admin, root, input), "400 invalid_request");
  const orders = database.prepare("SELECT id FROM grocery_orders");
  assert.equal(orders.get(), undefined);
});

test("whitespace-only product names are invalid", async (context) => {
  const { admin } = await pantryHarness(context, data.enabled);
  const lines = [{ ...data.orderLine(0), name: "   " }];
  const input = { ...data.orderPayload, lines };
  assert.equal(await result(admin, root, input), "400 invalid_request");
});
