import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Users = Awaited<ReturnType<typeof twoUsers>>;
type Requester = Users["admin"];
interface Reply {
  error?: string;
  state?: string;
  reason?: string | null;
  orders?: { intent: { id: number }; mark: string }[];
}

const workPayer = {
  name: "Work",
  daily_cents: 2500,
  weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
  windows: [
    { start: "10:00", end: "11:30" },
    { start: "14:00", end: "16:00" },
  ],
  delivery: "work",
  channels: ["groceries", "lunch"],
};
const day = "2026-01-05";

async function call(
  person: Requester,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await person.request(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

/** A person's agent token driving the MCP endpoint, as the private driver does. */
async function agentFor(users: Users, person: Requester, clientId: string) {
  const created = await call(person, "POST", "/api/agent-tokens", {
    client_id: clientId,
    user_id: person.user.id,
    name: "Example driver",
  });
  assert.equal(created.status, 201);
  const headers: Record<string, string> = {
    ...assertionHeader(
      await signAccessToken({ sub: "", common_name: clientId }),
    ),
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const rpc = async (method: string, params: unknown) => {
    const response = await users.app.request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const session = response.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    return JSON.parse((await response.text()).split("data: ").at(-1) ?? "")
      .result;
  };
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "example", version: "1.0.0" },
  });
  return async (name: string, args: unknown) => {
    const reply = await rpc("tools/call", { name, arguments: args });
    return reply.isError
      ? { error: JSON.parse(reply.content[0].text).error.code as string }
      : (reply.structuredContent as Reply);
  };
}

const lunchCart = (overrides: Record<string, unknown> = {}) => ({
  items: [
    { name: "Chicken bowl", quantity: "1", price_cents: 1500 },
    { name: "Side salad", quantity: "1", price_cents: 400 },
  ],
  subtotal_cents: 1900,
  tip_cents: 200,
  total_cents: 2100,
  restaurant_item_id: null,
  restaurant_variant: null,
  ...overrides,
});

const rowCount = (database: Database, table: string) =>
  (
    database.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
      n: number;
    }
  ).n;

/** An approved lunch intent for Monday 10:00 to 11:30 UTC, written through the real operations. */
async function withLunchIntent(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  for (const person of [users.admin, users.member])
    await planDay(users.database, person, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
    overage_cap_cents: 400,
  });
  assert.equal(saved.status, 200);
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  const set = await call(users.admin, "POST", "/api/plan/weeks/day", {
    day,
    revision: started.body.week.revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    estimate_cents: 2000,
  });
  const added = await call(users.admin, "POST", "/api/plan/orders", {
    day,
    revision: set.body.week.revision,
    purpose: "lunch",
  });
  assert.equal(added.status, 201);
  const intentId = added.body.intent.id as number;
  users.database
    .prepare("UPDATE plan_order_intents SET state = 'approved' WHERE id = ?")
    .run(intentId);
  const agent = await agentFor(users, users.admin, "example-driver");
  return { ...users, intentId, agent };
}

test("an approved lunch with no cart is due as needs_cart, and a cart report leaves it short of placing", async (context) => {
  const { database, setNow, agent, intentId } = await withLunchIntent(context);
  setNow("2026-01-05T09:00:00.000Z");
  assert.deepEqual((await agent("list_due_orders", {})).orders, []);
  assert.deepEqual(
    await agent("report_order_cart", { intent_id: intentId, ...lunchCart() }),
    { error: "order_window_closed" },
  );
  assert.equal(rowCount(database, "plan_order_carts"), 0);

  setNow("2026-01-05T10:30:00.000Z");
  const due = (await agent("list_due_orders", {})).orders;
  assert.deepEqual(
    (due ?? []).map((order) => [order.intent.id, order.mark]),
    [[intentId, "needs_cart"]],
  );
  const reported = await agent("report_order_cart", {
    intent_id: intentId,
    ...lunchCart(),
  });
  assert.deepEqual(
    [reported.state, reported.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  const stored = database
    .prepare("SELECT total_cents, cleared_at FROM plan_order_carts")
    .all();
  assert.deepEqual(stored, [{ total_cents: 2100, cleared_at: null }]);
  assert.equal(
    (
      database
        .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
        .get(intentId) as { state: string }
    ).state,
    "awaiting_confirm",
  );

  const repeated = await agent("report_order_cart", {
    intent_id: intentId,
    ...lunchCart(),
  });
  assert.equal(repeated.state, "awaiting_confirm");
  assert.equal(rowCount(database, "plan_order_carts"), 1);
});

const groceryCart = (overrides: Record<string, unknown> = {}) => ({
  items: [{ name: "Rice", quantity: "1", price_cents: 900 }],
  subtotal_cents: 900,
  tip_cents: 0,
  total_cents: 900,
  restaurant_item_id: null,
  restaurant_variant: null,
  ...overrides,
});

test("a different cart after the first was cleared still needs a new answer", async (context) => {
  const { database, setNow, agent, admin } = await withLunchIntent(context);
  const added = await call(admin, "POST", "/api/plan/orders", {
    day: "2026-01-06",
    revision: (await call(admin, "GET", "/api/plan/orders")).body.revision,
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 900, freshness: "staple" },
    ],
  });
  assert.equal(added.status, 201);
  const intentId = added.body.intent.id as number;
  await call(admin, "POST", "/api/plan/settings/auto-order", {
    auto_order: true,
  });
  database
    .prepare("UPDATE plan_order_intents SET state = 'approved' WHERE id = ?")
    .run(intentId);
  setNow("2026-01-06T10:30:00.000Z");
  const first = await agent("report_order_cart", {
    intent_id: intentId,
    ...groceryCart(),
  });
  assert.deepEqual([first.state, first.reason], ["claimable", null]);
  database.exec(
    "UPDATE plan_order_carts SET cleared_at = '2026-01-06T10:31:00.000Z'; UPDATE plan_order_intents SET state = 'approved' WHERE purpose = 'groceries'",
  );
  const different = await agent("report_order_cart", {
    intent_id: intentId,
    ...groceryCart({
      items: [{ name: "Rice", quantity: "2", price_cents: 900 }],
    }),
  });
  assert.deepEqual(
    [different.state, different.reason],
    ["awaiting_confirm", "cart_changed"],
  );
  assert.equal(rowCount(database, "plan_order_carts"), 2);
});
