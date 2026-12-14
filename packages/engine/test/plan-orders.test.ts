import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { assertTransition } from "../src/plan/order-lifecycle.ts";
import { windowInstants } from "../src/plan/order-window.ts";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

type Requester = Awaited<ReturnType<typeof twoUsers>>["admin"];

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
const rowCount = (database: Database, table: string) =>
  (
    database.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
      n: number;
    }
  ).n;
const failure = (code: string, status = 409) => [status, { error: { code } }];

const line = (name: string, estimate_cents: number) => ({
  name,
  quantity: "1",
  estimate_cents,
  freshness: "staple",
});
const groceries = (revision: number, cents: number, day = "2026-01-05") => ({
  day,
  revision,
  purpose: "groceries",
  payer: "Work",
  window: { start: "10:00", end: "11:30" },
  lines: [line("Rice", cents)],
});
const add = (person: Requester, body: unknown) =>
  call(person, "POST", "/api/plan/orders", body);
const cancel = (person: Requester, intent_id: number, revision: number) =>
  call(person, "POST", "/api/plan/orders/cancel", { intent_id, revision });
const lunchDay = (revision: number, day = "2026-01-05") => ({
  day,
  revision,
  budget_use: "lunch",
  payer: "Work",
  window: { start: "10:00", end: "11:30" },
  estimate_cents: 2000,
});

async function setup(context: Parameters<typeof twoUsers>[0]) {
  const users = await twoUsers(context, "fallback");
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow("2026-01-03T12:00:00.000Z");
  const saved = await call(users.admin, "POST", "/api/plan/settings", {
    payers: [workPayer],
    overage_cap_cents: 400,
  });
  assert.equal(saved.status, 200);
  const started = await call(users.admin, "POST", "/api/plan/weeks", {});
  assert.equal(started.status, 201);
  return { ...users, revision: started.body.week.revision as number };
}

test("an add past a capped payer's day budget is refused and succeeds after a cancel", async (context) => {
  const { admin, revision } = await setup(context);
  const first = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(revision, 1400),
  );
  assert.equal(first.status, 201);
  const second = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(first.body.revision, 1300),
  );
  assert.deepEqual(
    [second.status, second.body],
    failure("day_budget_exceeded"),
  );
  const unchanged = await call(admin, "GET", "/api/plan/orders");
  assert.equal(unchanged.body.revision, first.body.revision);
  assert.equal(unchanged.body.intents.length, 1);
  const cancelled = await call(admin, "POST", "/api/plan/orders/cancel", {
    intent_id: first.body.intent.id,
    revision: first.body.revision,
  });
  assert.equal(cancelled.status, 200);
  const replacement = await call(
    admin,
    "POST",
    "/api/plan/orders",
    groceries(cancelled.body.revision, 1300),
  );
  assert.equal(replacement.status, 201);
});

test("a lunch add checks the day's use, then its details, then a live lunch", async (context) => {
  const { admin, revision } = await setup(context);
  const lunch = (current: number) => ({
    day: "2026-01-05",
    revision: current,
    purpose: "lunch",
  });
  const none = await add(admin, lunch(revision));
  assert.deepEqual([none.status, none.body], failure("not_a_lunch_day", 400));
  const bare = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "toss_up",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    estimate_cents: 2000,
  });
  const tossUp = await add(admin, lunch(bare.body.week.revision));
  assert.deepEqual(
    [tossUp.status, tossUp.body],
    failure("not_a_lunch_day", 400),
  );
  const set = await call(
    admin,
    "POST",
    "/api/plan/weeks/day",
    lunchDay(bare.body.week.revision),
  );
  const first = await add(admin, lunch(set.body.week.revision));
  assert.equal(first.status, 201);
  assert.deepEqual(
    [first.body.intent.payer, first.body.intent.estimate_cents],
    ["Work", 2000],
  );
  const second = await add(admin, lunch(first.body.revision));
  assert.deepEqual(
    [second.status, second.body],
    failure("lunch_intent_exists"),
  );
  const given = await add(admin, {
    ...lunch(first.body.revision),
    payer: "Work",
  });
  assert.deepEqual(
    [given.status, given.body],
    failure("lunch_follows_day", 400),
  );
  const changed = await call(admin, "POST", "/api/plan/orders/change", {
    intent_id: first.body.intent.id,
    revision: first.body.revision,
    payer: "Work",
  });
  assert.deepEqual(
    [changed.status, changed.body],
    failure("lunch_follows_day"),
  );
  await cancel(admin, first.body.intent.id, first.body.revision);
  const gone = await call(admin, "POST", "/api/plan/orders/change", {
    intent_id: first.body.intent.id,
    revision: first.body.revision + 1,
    payer: "Work",
  });
  assert.deepEqual(
    [gone.status, gone.body],
    failure("order_transition_not_allowed"),
  );
});

test("an add checks the week, the revision, the day and the payer before writing", async (context) => {
  const { admin, database, revision } = await setup(context);
  const rejected: [unknown, string, number][] = [
    [groceries(revision + 1, 100), "stale_revision", 409],
    [groceries(revision, 100, "2026-02-02"), "not_found", 404],
    [{ ...groceries(revision, 100), payer: "Nobody" }, "unknown_payer", 400],
    [groceries(revision, 100, "2026-01-10"), "payer_weekday_not_allowed", 409],
    [
      { ...groceries(revision, 100), window: { start: "12:00", end: "13:00" } },
      "window_outside_payer",
      409,
    ],
    [
      { ...groceries(revision, 100), lines: undefined },
      "grocery_details_required",
      400,
    ],
  ];
  for (const [body, code, status] of rejected) {
    const result = await add(admin, body);
    assert.deepEqual([result.status, result.body], failure(code, status), code);
  }
  assert.equal(rowCount(database, "plan_order_intents"), 0);
  database.prepare("UPDATE plan_payers SET groceries = 0, lunch = 1").run();
  const channel = await add(admin, groceries(revision, 100));
  assert.deepEqual(
    [channel.status, channel.body],
    failure("payer_cannot_buy_groceries"),
  );
  database.prepare("UPDATE plan_payers SET groceries = 1").run();
});

test("today's ended window and past days are refused", async (context) => {
  const { admin, setNow, revision } = await setup(context);
  setNow("2026-01-05T12:00:00.000Z");
  const ended = await add(admin, groceries(revision, 100));
  assert.deepEqual([ended.status, ended.body], failure("order_window_closed"));
  const later = await add(admin, {
    ...groceries(revision, 100),
    window: { start: "14:00", end: "16:00" },
  });
  assert.equal(later.status, 201);
  const past = await add(
    admin,
    groceries(later.body.revision, 100, "2026-01-04"),
  );
  assert.deepEqual([past.status, past.body], failure("day_in_past"));
  setNow("2026-01-12T12:00:00.000Z");
  const closed = await add(
    admin,
    groceries(later.body.revision, 100, "2026-01-06"),
  );
  assert.deepEqual([closed.status, closed.body], failure("week_closed"));
});

test("a change keeps the day, rechecks the budget without the intent itself, and an approved week clears the cart", async (context) => {
  const { admin, database, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 1400));
  const other = await add(admin, groceries(first.body.revision, 1000));
  const change = (id: number, current: number, extra: object) =>
    call(admin, "POST", "/api/plan/orders/change", {
      intent_id: id,
      revision: current,
      ...extra,
    });
  const over = await change(first.body.intent.id, other.body.revision, {
    lines: [line("Beans", 1600)],
  });
  assert.deepEqual([over.status, over.body], failure("day_budget_exceeded"));
  const fits = await change(first.body.intent.id, other.body.revision, {
    lines: [line("Beans", 1500), line("Oats", 0)],
  });
  assert.equal(fits.status, 200);
  assert.deepEqual(
    [
      fits.body.intent.state,
      fits.body.intent.estimate_cents,
      fits.body.intent.lines.map(
        (entry: { position: number }) => entry.position,
      ),
    ],
    ["unapproved", 1500, [1, 2]],
  );
  const dayMove = await change(first.body.intent.id, fits.body.revision, {
    day: "2026-01-06",
  });
  assert.equal(dayMove.status, 400);
  const moved = await change(first.body.intent.id, fits.body.revision, {
    window: { start: "14:00", end: "16:00" },
  });
  assert.equal(moved.status, 200);
  const approvedRevision = await approveWeek(admin);
  const afterApproval = await change(other.body.intent.id, approvedRevision, {
    lines: [line("Pasta", 900)],
  });
  assert.deepEqual(
    [
      afterApproval.body.intent.state,
      afterApproval.body.intent.changed_after_approval,
    ],
    ["approved", true],
  );
  database
    .prepare(
      "UPDATE plan_order_intents SET state = 'awaiting_confirm' WHERE id = ?",
    )
    .run(other.body.intent.id);
  const reapproved = await change(
    other.body.intent.id,
    afterApproval.body.revision,
    {
      lines: [line("Pasta", 800)],
    },
  );
  assert.deepEqual(
    [
      reapproved.body.intent.state,
      reapproved.body.intent.changed_after_approval,
    ],
    ["approved", true],
  );
  const fresh = await add(
    admin,
    groceries(reapproved.body.revision, 100, "2026-01-06"),
  );
  assert.deepEqual(
    [fresh.body.intent.state, fresh.body.intent.changed_after_approval],
    ["approved", true],
  );
});

test("an intent that is placing cannot be changed or cancelled", async (context) => {
  const { admin, database, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 500));
  database
    .prepare("UPDATE plan_order_intents SET state = 'placing' WHERE id = ?")
    .run(first.body.intent.id);
  const edit = await call(admin, "POST", "/api/plan/orders/change", {
    intent_id: first.body.intent.id,
    revision: first.body.revision,
    lines: [line("Beans", 100)],
  });
  assert.deepEqual(
    [edit.status, edit.body],
    failure("order_transition_not_allowed"),
  );
  const stop = await cancel(admin, first.body.intent.id, first.body.revision);
  assert.deepEqual(
    [stop.status, stop.body],
    failure("order_transition_not_allowed"),
  );
  const read = await call(admin, "GET", "/api/plan/orders");
  assert.deepEqual(
    [
      read.body.revision,
      read.body.intents[0].state,
      read.body.intents[0].lines[0].name,
    ],
    [first.body.revision, "placing", "Rice"],
  );
});

test("the lifecycle table allows each event only from its states", () => {
  assert.doesNotThrow(() => assertTransition("none", "add_intent", "approved"));
  assert.doesNotThrow(() =>
    assertTransition("awaiting_confirm", "change_intent", "approved"),
  );
  assert.doesNotThrow(() =>
    assertTransition("placing", "report_failed", "failed"),
  );
  assert.doesNotThrow(() =>
    assertTransition("uncertain", "resolve_abandoned", "cancelled"),
  );
  const disallowed: [string, string, string][] = [
    ["claimable", "change_intent", "approved"],
    ["placing", "cancel", "cancelled"],
    ["uncertain", "day_change", "approved"],
    ["placed", "cancel", "cancelled"],
    ["unapproved", "change_intent", "approved"],
    ["cancelled", "window_closes", "cancelled"],
  ];
  for (const [from, event, to] of disallowed)
    assert.throws(() => assertTransition(from, event, to), {
      code: "order_transition_not_allowed",
    });
});

test("a cancel sets cancelled_at and another person's intent is not found", async (context) => {
  const { admin, member, database, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 500));
  const foreign = await cancel(member, first.body.intent.id, 1);
  assert.deepEqual([foreign.status, foreign.body], failure("not_found", 404));
  const foreignChange = await call(member, "POST", "/api/plan/orders/change", {
    intent_id: first.body.intent.id,
    revision: 1,
    payer: "Work",
  });
  assert.equal(foreignChange.status, 404);
  const stale = await cancel(admin, first.body.intent.id, revision);
  assert.deepEqual([stale.status, stale.body], failure("stale_revision"));
  const done = await cancel(admin, first.body.intent.id, first.body.revision);
  assert.equal(done.body.intent.state, "cancelled");
  assert.match(done.body.intent.cancelled_at, /^2026-01-03T12:00:00\.000Z$/);
  assert.equal(done.body.revision, first.body.revision + 1);
  const memberRead = await call(member, "GET", "/api/plan/orders");
  assert.deepEqual(memberRead.body, {
    week_start: null,
    revision: null,
    intents: [],
  });
  const again = await cancel(admin, first.body.intent.id, done.body.revision);
  assert.deepEqual(
    [again.status, again.body],
    failure("order_transition_not_allowed"),
  );
  assert.equal(
    (
      database
        .prepare(
          "SELECT count(*) AS n FROM plan_order_intents WHERE user_id = ?",
        )
        .get(member.user.id) as { n: number }
    ).n,
    0,
  );
});

test("a read shows the delivery label, the display cap and the payer of a past intent after its removal", async (context) => {
  const { admin, database, setNow, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 500));
  const read = await call(admin, "GET", "/api/plan/orders/2026-01-04");
  assert.deepEqual(
    [
      read.body.intents[0].delivery,
      read.body.intents[0].cap_cents,
      read.body.intents[0].window,
    ],
    ["work", 2900, { start: "10:00", end: "11:30" }],
  );
  // The intent is on a past day when its payer goes.
  setNow("2026-01-06T12:00:00.000Z");
  const removed = await call(admin, "POST", "/api/plan/settings", {
    payers: [],
  });
  assert.equal(removed.status, 200);
  assert.notEqual(
    (
      database
        .prepare("SELECT archived_at FROM plan_payers WHERE name = 'Work'")
        .get() as { archived_at: string | null }
    ).archived_at,
    null,
  );
  const after = await call(admin, "GET", "/api/plan/orders");
  assert.deepEqual(
    [after.body.intents[0].payer, after.body.intents[0].id],
    ["Work", first.body.intent.id],
  );
  const missing = await call(admin, "GET", "/api/plan/orders/2026-03-01");
  assert.equal(missing.status, 404);
});

test("the schema rejects a cancelled state without a time, and a fresh line without keep days", async (context) => {
  const { admin, database, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 500));
  assert.throws(() =>
    database
      .prepare("UPDATE plan_order_intents SET state = 'cancelled' WHERE id = ?")
      .run(first.body.intent.id),
  );
  assert.throws(() =>
    database
      .prepare(
        "INSERT INTO plan_order_lines (user_id, intent_id, position, name, quantity, estimate_cents, freshness) VALUES (?, ?, 2, 'Milk', '1', 100, 'fresh')",
      )
      .run(admin.user.id, first.body.intent.id),
  );
  assert.throws(() =>
    database.prepare("DELETE FROM plan_payers WHERE name = 'Work'").run(),
  );
});

test("sixty longest lines fit the HTTP and MCP request limits", async (context) => {
  const { app, admin, database, setNow } = await twoUsers(context, "access");
  await planDay(database, admin, "UTC");
  setNow("2026-01-01T00:00:10.000Z");
  await call(admin, "POST", "/api/plan/settings", { payers: [workPayer] });
  const started = await call(admin, "POST", "/api/plan/weeks", {});
  const widest = (day: string, current: number) => ({
    ...groceries(current, 1, day),
    lines: Array.from({ length: 60 }, () => ({
      name: "\u0001".repeat(80),
      quantity: "\u0001".repeat(40),
      estimate_cents: 1,
      freshness: "fresh",
      keep_days: 60,
      freeze_on_arrival: true,
    })),
  });
  const body = widest("2026-01-05", started.body.week.revision);
  assert.ok(JSON.stringify(body).length > 45_000);
  const viaHttp = await add(admin, body);
  assert.equal(viaHttp.status, 201);
  await call(admin, "POST", "/api/agent-tokens", {
    client_id: "example-orders-agent",
    user_id: admin.user.id,
    name: "Example agent",
  });
  const headers: Record<string, string> = {
    ...assertionHeader(
      await signAccessToken({ sub: "", common_name: "example-orders-agent" }),
    ),
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const rpc = async (method: string, params: unknown) => {
    const response = await app.request("/mcp", {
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
  const viaMcp = await rpc("tools/call", {
    name: "add_order_intent",
    arguments: widest("2026-01-06", viaHttp.body.revision),
  });
  assert.notEqual(viaMcp.isError, true);
  assert.equal(viaMcp.structuredContent.intent.lines.length, 60);
});

test("a window maps to instants in the person's zone and day start", () => {
  const person = { timezone: "America/New_York", day_start_hour: 4 };
  const iso = (value: { start: Date; end: Date }) => [
    value.start.toISOString(),
    value.end.toISOString(),
  ];
  assert.deepEqual(iso(windowInstants(person, "2026-01-05", 600, 690)), [
    "2026-01-05T15:00:00.000Z",
    "2026-01-05T16:30:00.000Z",
  ]);
  assert.deepEqual(iso(windowInstants(person, "2026-03-08", 600, 690)), [
    "2026-03-08T14:00:00.000Z",
    "2026-03-08T15:30:00.000Z",
  ]);
  assert.deepEqual(iso(windowInstants(person, "2026-01-05", 120, 180)), [
    "2026-01-06T07:00:00.000Z",
    "2026-01-06T08:00:00.000Z",
  ]);
  // A window inside the skipped spring-forward hour never ends before it starts.
  assert.deepEqual(
    iso(
      windowInstants({ ...person, day_start_hour: 0 }, "2026-03-08", 150, 195),
    ),
    ["2026-03-08T07:00:00.000Z", "2026-03-08T07:15:00.000Z"],
  );
  assert.throws(() => windowInstants(person, "2026-01-05", 210, 270), {
    code: "window_crosses_day",
  });
});

test("a change after the window ended on an earlier day is refused", async (context) => {
  const { admin, setNow, revision } = await setup(context);
  const first = await add(admin, groceries(revision, 500));
  setNow("2026-01-06T12:00:00.000Z");
  const late = await call(admin, "POST", "/api/plan/orders/change", {
    intent_id: first.body.intent.id,
    revision: first.body.revision,
    lines: [line("Beans", 100)],
  });
  assert.deepEqual([late.status, late.body], failure("order_window_closed"));
  const read = await call(admin, "GET", "/api/plan/orders");
  assert.deepEqual(
    [read.body.revision, read.body.intents[0].lines[0].name],
    [first.body.revision, "Rice"],
  );
});

const setDay = (person: Requester, body: object) =>
  call(person, "POST", "/api/plan/weeks/day", body);
const readIntent = async (person: Requester) =>
  (await call(person, "GET", "/api/plan/orders")).body;

/** Frees every day so the week honestly passes, submits it and approves it; returns the new revision. */
async function approveWeek(person: Requester) {
  await call(person, "POST", "/api/plan/settings", { free_days_per_week: 7 });
  const week = () => call(person, "GET", "/api/plan/weeks/2026-01-04");
  const { start_day } = (await week()).body.week;
  const days = [4, 5, 6, 7, 8, 9, 10].map(
    (day) => `2026-01-${String(day).padStart(2, "0")}`,
  );
  for (const day of days) {
    const freed = await setDay(person, {
      day,
      revision: (await week()).body.week.revision,
      free: true,
    });
    assert.equal(freed.status, 200);
  }
  const revision = (await week()).body.week.revision as number;
  const submitted = await call(person, "POST", "/api/plan/weeks/submit", {
    week_start: start_day,
    revision,
  });
  assert.equal(submitted.body.submitted, true);
  const approved = await call(person, "POST", "/api/questions/answer", {
    id: submitted.body.question_id,
    answer: { action: "approve", mutation_id: crypto.randomUUID() },
  });
  assert.equal(approved.status, 200);
  return revision;
}

async function withLunchIntent(context: Parameters<typeof twoUsers>[0]) {
  const users = await setup(context);
  const set = await setDay(users.admin, lunchDay(users.revision));
  const added = await add(users.admin, {
    day: "2026-01-05",
    revision: set.body.week.revision,
    purpose: "lunch",
  });
  assert.equal(added.status, 201);
  return {
    ...users,
    revision: added.body.revision as number,
    intentId: added.body.intent.id as number,
  };
}
const dayOf = "2026-01-05";
const markLunch = (database: Database, state: string) =>
  database
    .prepare("UPDATE plan_order_intents SET state = ? WHERE purpose = 'lunch'")
    .run(state);

test("a lunch window change moves the live lunch intent, and leaving lunch is refused while it lives", async (context) => {
  const { admin, revision } = await withLunchIntent(context);
  const moved = await setDay(admin, {
    ...lunchDay(revision),
    window: { start: "14:00", end: "16:00" },
  });
  assert.equal(moved.status, 200);
  const read = await readIntent(admin);
  assert.deepEqual(
    [read.revision, read.intents[0].window, read.intents[0].state],
    [revision + 1, { start: "14:00", end: "16:00" }, "unapproved"],
  );
  const away = await setDay(admin, {
    day: "2026-01-05",
    revision: revision + 1,
    budget_use: "groceries",
  });
  assert.deepEqual([away.status, away.body], failure("lunch_intent_live"));
  const after = await call(admin, "GET", "/api/plan/weeks");
  assert.deepEqual(
    [after.body.week.revision, after.body.week.days[1].budget_use],
    [revision + 1, "lunch"],
  );
});

test("a free-only or repeated edit leaves a placing lunch alone, and any other change is refused", async (context) => {
  const { admin, database, revision } = await withLunchIntent(context);
  markLunch(database, "placing");
  const free = await setDay(admin, { day: dayOf, revision, free: true });
  const same = await setDay(admin, lunchDay(revision + 1));
  assert.deepEqual([free.status, same.status], [200, 200]);
  for (const change of [{ estimate_cents: 1800 }, { budget_use: "none" }]) {
    const refused = await setDay(admin, {
      day: dayOf,
      revision: revision + 2,
      ...change,
    });
    assert.deepEqual(
      [refused.status, refused.body],
      failure("order_in_progress"),
    );
  }
  const read = await readIntent(admin);
  assert.deepEqual(
    [read.revision, read.intents[0].state, read.intents[0].estimate_cents],
    [revision + 2, "placing", 2000],
  );
});

test("an approved week's lunch returns to approved with the new values and the budget and window rules apply", async (context) => {
  const { admin, database, setNow, revision } = await withLunchIntent(context);
  const other = await add(admin, groceries(revision, 500));
  assert.equal(other.status, 201);
  const next = await approveWeek(admin);
  markLunch(database, "awaiting_confirm");
  const over = await setDay(admin, { ...lunchDay(next), estimate_cents: 2100 });
  assert.deepEqual([over.status, over.body], failure("day_budget_exceeded"));
  const fits = await setDay(admin, { ...lunchDay(next), estimate_cents: 1500 });
  assert.equal(fits.status, 200);
  const lunch = (await readIntent(admin)).intents.find(
    (entry: { purpose: string }) => entry.purpose === "lunch",
  );
  assert.deepEqual(
    [lunch.state, lunch.changed_after_approval, lunch.estimate_cents],
    ["approved", true, 1500],
  );
  markLunch(database, "claimable");
  const claimable = await setDay(admin, {
    ...lunchDay(next + 1),
    window: { start: "14:00", end: "16:00" },
  });
  assert.deepEqual(
    [claimable.status, claimable.body],
    failure("order_in_progress"),
  );
  markLunch(database, "approved");
  setNow("2026-01-05T12:00:00.000Z");
  const ended = await setDay(admin, lunchDay(next + 1));
  assert.deepEqual([ended.status, ended.body], failure("order_window_closed"));
});

test("an $18 replacement lunch is a day edit after a cancel, then an add; another person's day is not blocked", async (context) => {
  const { admin, member, revision, intentId } = await withLunchIntent(context);
  const memberWeek = await call(member, "POST", "/api/plan/weeks", {});
  const memberDay = await setDay(member, {
    day: dayOf,
    revision: memberWeek.body.week.revision,
    budget_use: "groceries",
  });
  assert.equal(memberDay.status, 200);
  const cancelled = await cancel(admin, intentId, revision);
  const edited = await setDay(admin, {
    ...lunchDay(cancelled.body.revision),
    estimate_cents: 1800,
  });
  const replacement = await add(admin, {
    day: dayOf,
    revision: edited.body.week.revision,
    purpose: "lunch",
  });
  assert.equal(replacement.status, 201);
  const { intents } = await readIntent(admin);
  assert.deepEqual(
    intents.map((entry: { state: string; estimate_cents: number }) => [
      entry.state,
      entry.estimate_cents,
    ]),
    [
      ["cancelled", 2000],
      ["unapproved", 1800],
    ],
  );
});
