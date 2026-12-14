import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { assertionHeader, signAccessToken } from "../auth-support.ts";
import { planDay } from "./plan-day.ts";
import { twoUsers } from "./two-users.ts";

export type Users = Awaited<ReturnType<typeof twoUsers>>;
export type Requester = Users["admin"];
export interface Reply {
  error?: string;
  state?: string;
  reason?: string | null;
  out_of_pocket_cents?: number;
  [field: string]: unknown;
}

export const workPayer = {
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
export const day = "2026-01-05";

export async function call(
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
export async function agentFor(
  users: Users,
  ownerId: number,
  clientId: string,
) {
  const created = await call(users.admin, "POST", "/api/agent-tokens", {
    client_id: clientId,
    user_id: ownerId,
    name: "Example driver",
  });
  assert.equal(created.status, 201);
  const headers: Record<string, string> = {
    ...assertionHeader(
      await signAccessToken({
        sub: "",
        common_name: clientId,
        exp: 4_000_000_000,
      }),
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
  return async (name: string, args: unknown): Promise<Reply> => {
    const reply = await rpc("tools/call", { name, arguments: args });
    if (!reply.isError) return reply.structuredContent as Reply;
    const text = reply.content[0].text as string;
    // Input validation fails in the MCP layer with plain text, not an operation error body.
    return { error: text.startsWith("{") ? JSON.parse(text).error.code : text };
  };
}

export const lunchCart = (overrides: Record<string, unknown> = {}) => ({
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

export const rowCount = (database: Database, table: string) =>
  (
    database.prepare(`SELECT count(*) AS total FROM ${table}`).get() as {
      total: number;
    }
  ).total;

export const groceryDay = "2026-01-06";

/**
 * An approved lunch intent on Monday and an approved grocery intent on Tuesday (both 10:00 to
 * 11:30 UTC), with auto order on. The browser steps run first because an Access token expires.
 */
export async function withIntents(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "access");
  for (const person of [users.admin, users.member])
    await planDay(users.database, person, "UTC");
  users.setNow("2026-01-01T00:00:10.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
    overage_cap_cents: 400,
  });
  assert.equal(saved.status, 200);
  await call(users.admin, "POST", "/api/plan/settings/auto-order", {
    auto_order: true,
  });
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  const set = await call(users.admin, "POST", "/api/plan/weeks/day", {
    day,
    revision: started.body.week.revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    estimate_cents: 2000,
  });
  const lunch = await call(users.admin, "POST", "/api/plan/orders", {
    day,
    revision: set.body.week.revision,
    purpose: "lunch",
  });
  const groceries = await call(users.admin, "POST", "/api/plan/orders", {
    day: groceryDay,
    revision: lunch.body.revision,
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 900, freshness: "staple" },
    ],
  });
  assert.deepEqual([lunch.status, groceries.status], [201, 201]);
  users.database.exec("UPDATE plan_order_intents SET state = 'approved'");
  const agent = await agentFor(users, users.admin.user.id, "example-driver");
  const memberAgent = await agentFor(
    users,
    users.member.user.id,
    "example-member-driver",
  );
  return {
    ...users,
    memberAgent,
    lunchId: lunch.body.intent.id as number,
    groceryId: groceries.body.intent.id as number,
    agent,
  };
}

export const groceryCart = (overrides: Record<string, unknown> = {}) => ({
  items: [{ name: "Rice", quantity: "1", price_cents: 900 }],
  subtotal_cents: 900,
  tip_cents: 0,
  total_cents: 900,
  restaurant_item_id: null,
  restaurant_variant: null,
  ...overrides,
});

/**
 * An approved lunch intent for the other person on the same day, in their timezone. Run it
 * straight after `withIntents`, while the browser steps still work.
 */
export async function memberLunch(
  { database, member }: Awaited<ReturnType<typeof withIntents>>,
  timezone = "UTC",
) {
  database
    .prepare("UPDATE users SET timezone = ? WHERE id = ?")
    .run(timezone, member.user.id);
  await call(member, "POST", "/api/plan/settings", {
    payers: [workPayer],
    overage_cap_cents: 400,
  });
  const started = await call(member, "POST", "/api/plan/weeks", {});
  const set = await call(member, "POST", "/api/plan/weeks/day", {
    day,
    revision: started.body.week.revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    estimate_cents: 2000,
  });
  const lunch = await call(member, "POST", "/api/plan/orders", {
    day,
    revision: set.body.week.revision,
    purpose: "lunch",
  });
  assert.equal(lunch.status, 201);
  database
    .prepare(
      "UPDATE plan_order_intents SET state = 'approved' WHERE user_id = ?",
    )
    .run(member.user.id);
  return lunch.body.intent.id as number;
}
