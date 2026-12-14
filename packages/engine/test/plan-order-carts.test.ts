import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { remainingOnDay } from "../src/plan/order-budget.ts";
import { moveIntent } from "../src/plan/order-lifecycle.ts";
import { windowOpenNow } from "../src/plan/order-window.ts";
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
  out_of_pocket_cents?: number;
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
async function agentFor(users: Users, ownerId: number, clientId: string) {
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
    database.prepare(`SELECT count(*) AS total FROM ${table}`).get() as {
      total: number;
    }
  ).total;

const groceryDay = "2026-01-06";

/**
 * An approved lunch intent on Monday and an approved grocery intent on Tuesday (both 10:00 to
 * 11:30 UTC), with auto order on. The browser steps run first because an Access token expires.
 */
async function withIntents(context: Parameters<typeof twoUsers>[0]) {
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

test("a lunch cart report is refused before its window and then leaves the intent short of placing", async (context) => {
  const {
    database,
    setNow,
    agent,
    lunchId: intentId,
  } = await withIntents(context);
  setNow("2026-01-05T09:00:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", { intent_id: intentId, ...lunchCart() }),
    { error: "order_window_closed" },
  );
  assert.equal(rowCount(database, "plan_order_carts"), 0);

  setNow("2026-01-05T10:30:00.000Z");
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
  const { database, setNow, agent, groceryId } = await withIntents(context);
  setNow("2026-01-06T10:30:00.000Z");
  const first = await agent("report_order_cart", {
    intent_id: groceryId,
    ...groceryCart(),
  });
  assert.deepEqual([first.state, first.reason], ["claimable", null]);
  database.exec(
    "UPDATE plan_order_carts SET cleared_at = '2026-01-06T10:31:00.000Z'; UPDATE plan_order_intents SET state = 'approved' WHERE purpose = 'groceries'",
  );
  const different = await agent("report_order_cart", {
    intent_id: groceryId,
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

const intentRow = (database: Database, id: number) =>
  database
    .prepare(
      "SELECT id, user_id, state, changed_after_approval, cancelled_at FROM plan_order_intents WHERE id = ?",
    )
    .get(id) as {
    id: number;
    user_id: number;
    state: string;
    changed_after_approval: number;
    cancelled_at: string | null;
  };
const openQuestion = (
  database: Database,
  userId: number,
  subject: number,
  kind: string,
) =>
  (
    database
      .prepare(
        "INSERT INTO questions (user_id, kind, subject_ref, prompt, answer_schema, status, created_at) VALUES (?, ?, ?, 'Example', '{}', 'open', '2026-01-01T00:00:10.000Z') RETURNING id",
      )
      .get(userId, kind, String(subject)) as { id: number }
  ).id;
const questionStatuses = (database: Database, ids: number[]) =>
  ids.map(
    (id) =>
      (
        database
          .prepare("SELECT status FROM questions WHERE id = ?")
          .get(id) as { status: string }
      ).status,
  );
const at = "2026-01-05T10:40:00.000Z";

test("the writer supersedes the siblings of an answered question, never the answered one", async (context) => {
  const { database, admin, lunchId, groceryId } = await withIntents(context);
  const userId = admin.user.id;
  database
    .prepare(
      "UPDATE plan_order_intents SET state = 'awaiting_confirm' WHERE id = ?",
    )
    .run(lunchId);
  const answered = openQuestion(database, userId, lunchId, "order_over_limit");
  const sibling = openQuestion(database, userId, lunchId, "confirm_order");
  const other = openQuestion(database, userId, groceryId, "confirm_order");
  moveIntent(database, intentRow(database, lunchId), {
    event: "approve_once",
    to: "claimable",
    at,
    answeringQuestionId: answered,
  });
  assert.deepEqual(questionStatuses(database, [answered, sibling, other]), [
    "open",
    "answered",
    "open",
  ]);
  assert.equal(
    (
      database
        .prepare("SELECT answer FROM questions WHERE id = ?")
        .get(sibling) as { answer: string | null }
    ).answer,
    null,
  );
  moveIntent(database, intentRow(database, lunchId), {
    event: "cancel",
    to: "cancelled",
    at,
  });
  assert.deepEqual(questionStatuses(database, [answered, other]), [
    "answered",
    "open",
  ]);
  assert.equal(intentRow(database, lunchId).cancelled_at, at);
});

test("the writer sets the change mark on a change, keeps it on a failed report, clears it on week approval and the cart on a return to approved", async (context) => {
  const { database, admin, groceryId } = await withIntents(context);
  const move = (event: string, to: string) =>
    moveIntent(database, intentRow(database, groceryId), {
      event,
      to: to as "approved",
      at,
    });
  const state = () => intentRow(database, groceryId);
  move("change_intent", "approved");
  assert.deepEqual(
    [state().state, state().changed_after_approval],
    ["approved", 1],
  );
  database.exec("UPDATE plan_order_intents SET state = 'unapproved'");
  move("week_approval", "approved");
  assert.equal(state().changed_after_approval, 0);
  database
    .prepare(
      "UPDATE plan_order_intents SET changed_after_approval = 1, state = 'placing' WHERE id = ?",
    )
    .run(groceryId);
  database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 900, 0, 900, ?)",
    )
    .run(admin.user.id, groceryId, at);
  move("report_failed", "approved");
  assert.deepEqual(
    [state().state, state().changed_after_approval],
    ["approved", 1],
  );
  assert.equal(
    database.prepare("SELECT cleared_at FROM plan_order_carts").pluck().get(),
    at,
  );
});

test("a job-style cancel of an unapproved intent in a submitted week leaves the week alone", async (context) => {
  const { database, groceryId } = await withIntents(context);
  database.exec(
    "UPDATE plan_order_intents SET state = 'unapproved'; UPDATE plan_weeks SET state = 'submitted'",
  );
  const week = () =>
    database.prepare("SELECT state, revision FROM plan_weeks").get();
  const before = week();
  moveIntent(database, intentRow(database, groceryId), {
    event: "window_closes",
    to: "cancelled",
    at,
  });
  assert.deepEqual(week(), before);
});

test("a changed cart supersedes the open question and an identical report or reworded reason writes nothing", async (context) => {
  const { database, admin, setNow, agent, lunchId } =
    await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() });
  const question = openQuestion(
    database,
    admin.user.id,
    lunchId,
    "confirm_order",
  );
  await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ over_limit_reason: "bundle deal" }),
  });
  assert.deepEqual(questionStatuses(database, [question]), ["open"]);
  assert.equal(rowCount(database, "plan_order_carts"), 1);
  const changed = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 2200 }),
  });
  assert.deepEqual(
    [changed.state, changed.reason],
    ["awaiting_confirm", "needs_confirmation"],
  );
  assert.deepEqual(questionStatuses(database, [question]), ["answered"]);
  assert.deepEqual(
    database
      .prepare(
        "SELECT total_cents, cleared_at IS NULL AS current FROM plan_order_carts ORDER BY id",
      )
      .all(),
    [
      { total_cents: 2100, current: 0 },
      { total_cents: 2200, current: 1 },
    ],
  );
});

test("a cart over what other intents left is over the limit, and a resolved total counts in place of the driver's", async (context) => {
  const { database, admin, setNow, agent, lunchId, groceryId } =
    await withIntents(context);
  database
    .prepare(
      "UPDATE plan_order_intents SET day = ?, state = 'placed' WHERE id = ?",
    )
    .run(day, groceryId);
  setNow("2026-01-05T10:30:00.000Z");
  const owner = admin.user.id;
  const cart = database
    .prepare(
      "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 2200, 0, 2200, ?) RETURNING id",
    )
    .pluck()
    .get(owner, groceryId, at);
  const claim = database
    .prepare(
      "INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at, result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, result_at) VALUES (?, ?, ?, ?, 'Work', 'work', 0, ?, ?, 'placed', 2100, 0, 0, 'ext-1', ?) RETURNING id",
    )
    .pluck()
    .get(owner, groceryId, cart, crypto.randomUUID(), at, at, at);
  const over = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 900 }),
  });
  assert.deepEqual(
    [over.reason, over.out_of_pocket_cents],
    ["over_limit", 500],
  );
  database
    .prepare(
      "UPDATE plan_order_claims SET resolution = 'placed', resolved_total_cents = 2000, resolved_at = ? WHERE id = ?",
    )
    .run(at, claim);
  const resolved = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ total_cents: 899 }),
  });
  assert.deepEqual(
    [resolved.reason, resolved.out_of_pocket_cents],
    ["needs_confirmation", 399],
  );
  const payer = {
    id: database.prepare("SELECT id FROM plan_payers").pluck().get() as number,
    daily_cents: 2500,
  };
  database.exec("DELETE FROM plan_order_claims");
  assert.throws(
    () => remainingOnDay(database, owner, payer, day, lunchId),
    /without a total/,
  );
});

function seedRestaurantItem(
  database: Database,
  userId: number,
  variants = [""],
) {
  const restaurant = database
    .prepare(
      "INSERT INTO restaurants (user_id, source, source_id, name) VALUES (?, 'example', ?, 'Example Grill') RETURNING id",
    )
    .pluck()
    .get(userId, `r${userId}`);
  const item = database
    .prepare(
      "INSERT INTO restaurant_items (user_id, restaurant_id, source_id, name, first_seen, last_seen) VALUES (?, ?, 'i1', 'Chicken bowl', ?, ?) RETURNING id",
    )
    .pluck()
    .get(userId, restaurant, at, at) as number;
  for (const variant of variants)
    database
      .prepare(
        "INSERT INTO restaurant_item_variants (user_id, item_id, variant) VALUES (?, ?, ?)",
      )
      .run(userId, item, variant);
  return item;
}

test("a restaurant item is stored for the owner's lunch and refused on groceries or for another owner", async (context) => {
  const { database, admin, member, setNow, agent, lunchId, groceryId } =
    await withIntents(context);
  const ownItem = seedRestaurantItem(database, admin.user.id);
  const otherItem = seedRestaurantItem(database, member.user.id);
  const reference = (item: number) => ({
    restaurant_item_id: item,
    restaurant_variant: "",
  });
  setNow("2026-01-05T10:30:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(reference(otherItem)),
    }),
    { error: "restaurant_item_not_found" },
  );
  const unpaired = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: ownItem }),
  });
  assert.match(unpaired.error ?? "", /Invalid input/);
  assert.equal(
    (
      await agent("report_order_cart", {
        intent_id: lunchId,
        ...lunchCart(reference(ownItem)),
      })
    ).state,
    "awaiting_confirm",
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT restaurant_item_id AS item, restaurant_variant AS variant FROM plan_order_carts",
      )
      .all(),
    [{ item: ownItem, variant: "" }],
  );
  setNow("2026-01-06T10:30:00.000Z");
  assert.deepEqual(
    await agent("report_order_cart", {
      intent_id: groceryId,
      ...groceryCart(reference(ownItem)),
    }),
    { error: "restaurant_item_on_groceries" },
  );
});

test("another owner's intent is not found, and an intent past the cart rows is refused", async (context) => {
  const { database, setNow, agent, memberAgent, lunchId } =
    await withIntents(context);
  setNow("2026-01-05T10:30:00.000Z");
  assert.deepEqual(
    await memberAgent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(),
    }),
    { error: "not_found" },
  );
  assert.equal(rowCount(database, "plan_order_carts"), 0);
  database
    .prepare("UPDATE plan_order_intents SET state = 'placing' WHERE id = ?")
    .run(lunchId);
  assert.deepEqual(
    await agent("report_order_cart", { intent_id: lunchId, ...lunchCart() }),
    { error: "order_transition_not_allowed" },
  );
});

test("a window is open from its start to just before its end, and a stored window that cannot map is closed", () => {
  const person = { timezone: "UTC", day_start_hour: 4 };
  const open = (now: string, start = 600, end = 690) =>
    windowOpenNow(person, day, start, end, new Date(now));
  assert.deepEqual(
    [
      open("2026-01-05T09:59:59.999Z"),
      open("2026-01-05T10:00:00.000Z"),
      open("2026-01-05T11:29:59.999Z"),
      open("2026-01-05T11:30:00.000Z"),
    ],
    [false, true, true, false],
  );
  assert.equal(open("2026-01-05T10:30:00.000Z", 210, 270), false);
});

test("one current cart per intent, a claim only on its own intent's cart, and one placement per intent", async (context) => {
  const { database, admin, lunchId, groceryId } = await withIntents(context);
  const owner = admin.user.id;
  const cart = (intent: number) =>
    database
      .prepare(
        "INSERT INTO plan_order_carts (user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at) VALUES (?, ?, 100, 0, 100, ?) RETURNING id",
      )
      .pluck()
      .get(owner, intent, at) as number;
  const lunchCartId = cart(lunchId);
  assert.throws(() => cart(lunchId), /UNIQUE/);
  const claim = (intent: number, cartId: number, placed = false) =>
    database
      .prepare(
        `INSERT INTO plan_order_claims (user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at${placed ? ", result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, result_at" : ""}) VALUES (?, ?, ?, ?, 'Work', 'work', 0, ?, ?${placed ? ", 'placed', 100, 0, 0, 'ext', ?" : ""})`,
      )
      .run(
        owner,
        intent,
        cartId,
        crypto.randomUUID(),
        at,
        at,
        ...(placed ? [at] : []),
      );
  assert.throws(() => claim(groceryId, lunchCartId), /FOREIGN KEY/);
  claim(lunchId, lunchCartId, true);
  assert.throws(() => claim(lunchId, lunchCartId, true), /UNIQUE/);
});

test("a catalog item with no variant row takes its empty variant, and a named variant must exist", async (context) => {
  const { database, admin, setNow, agent, lunchId } =
    await withIntents(context);
  const bare = seedRestaurantItem(database, admin.user.id, []);
  setNow("2026-01-05T10:30:00.000Z");
  const named = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: bare, restaurant_variant: "Large" }),
  });
  assert.deepEqual(named, { error: "restaurant_item_not_found" });
  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart({ restaurant_item_id: bare, restaurant_variant: "" }),
  });
  assert.equal(reported.state, "awaiting_confirm");
  assert.deepEqual(
    database
      .prepare("SELECT variant FROM restaurant_item_variants WHERE item_id = ?")
      .all(bare),
    [{ variant: "" }],
  );
});

test("a grocery cart needs confirmation when auto order is off or the intent changed after approval", async (context) => {
  const { database, setNow, agent, groceryId } = await withIntents(context);
  setNow("2026-01-06T10:30:00.000Z");
  const cases = [
    ["auto order off", "UPDATE plan_settings SET auto_order = 0"],
    [
      "changed after approval",
      "UPDATE plan_order_intents SET changed_after_approval = 1",
    ],
  ];
  for (const [label, change] of cases) {
    database.exec(
      "DELETE FROM plan_order_cart_items; DELETE FROM plan_order_carts; UPDATE plan_settings SET auto_order = 1; UPDATE plan_order_intents SET changed_after_approval = 0, state = 'approved'",
    );
    database.exec(change as string);
    const reported = await agent("report_order_cart", {
      intent_id: groceryId,
      ...groceryCart(),
    });
    assert.deepEqual(
      [reported.state, reported.reason],
      ["awaiting_confirm", "needs_confirmation"],
      label,
    );
  }
});
