import assert from "node:assert/strict";
import {
  assertionHeader,
  requestedWith,
  signAccessToken,
} from "./auth-support.ts";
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
const homeCard = {
  name: "Home card",
  daily_cents: null,
  weekdays: ["sunday", "saturday"],
  windows: [{ start: "09:00", end: "12:00" }],
  delivery: "home",
  channels: ["groceries"],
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
const failure = (code: string, status = 400) => [status, { error: { code } }];
const saveSettings = (person: Requester, body: unknown) =>
  call(person, "POST", "/api/plan/settings", body);

async function setup(
  context: Parameters<typeof twoUsers>[0],
  mode: "access" | "fallback" = "fallback",
  now = "2026-01-03T12:00:00.000Z",
) {
  const users = await twoUsers(context, mode);
  await planDay(users.database, users.admin, "UTC");
  await planDay(users.database, users.member, "UTC");
  users.setNow(now);
  return users;
}

async function startWeek(person: Requester) {
  const started = await call(person, "POST", "/api/plan/weeks", {});
  assert.equal(started.status, 201);
  return started.body.week.revision as number;
}

test("a work payer saves with auto_order still off", async (context) => {
  const { admin } = await setup(context);
  const saved = await saveSettings(admin, {
    payers: [workPayer, homeCard],
    overage_cap_cents: 400,
    tip_percent: 18,
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.payers, [homeCard, workPayer]);
  assert.deepEqual(
    [
      saved.body.settings.auto_order,
      saved.body.settings.overage_cap_cents,
      saved.body.settings.tip_percent,
    ],
    [false, 400, 18],
  );
  const kept = await saveSettings(admin, { keep_days: 5 });
  assert.deepEqual(kept.body.payers, [homeCard, workPayer]);
  const dropped = await saveSettings(admin, { payers: [workPayer] });
  assert.deepEqual(dropped.body.payers, [workPayer]);
  assert.equal(dropped.body.settings.tip_percent, 18);
});

test("invalid windows, unknown weekdays and negative amounts are rejected and change nothing", async (context) => {
  const { admin } = await setup(context);
  const withWindows = (windows: { start: string; end: string }[]) => ({
    payers: [{ ...workPayer, windows }],
  });
  const cases: [unknown, string][] = [
    [withWindows([{ start: "11:00", end: "10:00" }]), "invalid_window"],
    [withWindows([{ start: "10:00", end: "25:00" }]), "invalid_window"],
    [withWindows([]), "invalid_window"],
    [
      withWindows([
        { start: "10:00", end: "12:00" },
        { start: "11:00", end: "13:00" },
      ]),
      "invalid_window",
    ],
    [{ payers: [{ ...workPayer, weekdays: ["funday"] }] }, "unknown_weekday"],
    [{ payers: [{ ...workPayer, weekdays: [] }] }, "weekdays_required"],
    [{ payers: [{ ...workPayer, daily_cents: -1 }] }, "invalid_amount"],
    [{ payers: [{ ...workPayer, daily_cents: 12.5 }] }, "invalid_amount"],
    [{ overage_cap_cents: -400 }, "invalid_amount"],
    [{ tip_percent: 120 }, "setting_out_of_range"],
    [
      { payers: [workPayer, { ...workPayer, name: "WORK" }] },
      "duplicate_payer",
    ],
  ];
  for (const [body, code] of cases) {
    const rejected = await saveSettings(admin, body);
    assert.deepEqual([rejected.status, rejected.body], failure(code), code);
  }
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.deepEqual(read.body.payers, []);
  assert.equal(read.body.settings.overage_cap_cents, 0);
});

test("an agent token cannot change auto_order", async (context) => {
  // Access tokens expire, so this test keeps the clock near their issue time.
  const { admin, app, database } = await setup(
    context,
    "access",
    "2026-01-01T00:00:10.000Z",
  );
  const mapping = await call(admin, "POST", "/api/agent-tokens", {
    client_id: "Invented-Agent",
    user_id: admin.user.id,
    name: "Agent",
  });
  assert.equal(mapping.status, 201);
  const headers = {
    ...assertionHeader(
      await signAccessToken({ sub: "", common_name: "Invented-Agent" }),
    ),
    ...requestedWith,
  };
  const agent = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const stored = () =>
    database
      .prepare("SELECT auto_order FROM plan_settings WHERE user_id = ?")
      .get(admin.user.id);
  const route = "/api/plan/settings/auto-order";
  const turnedOn = await agent("POST", route, { auto_order: true });
  assert.deepEqual([turnedOn.status, turnedOn.body], failure("forbidden", 403));
  const viaSettings = await agent("POST", "/api/plan/settings", {
    auto_order: true,
  });
  assert.deepEqual(
    [viaSettings.status, viaSettings.body],
    failure("invalid_request"),
  );
  assert.equal(stored(), undefined);
  assert.equal(
    (await call(admin, "GET", "/api/plan/settings")).body.settings.auto_order,
    false,
  );

  const browserOn = await call(admin, "POST", route, { auto_order: true });
  assert.deepEqual(
    [browserOn.status, browserOn.body],
    [200, { auto_order: true }],
  );
  const agentSave = await agent("POST", "/api/plan/settings", { keep_days: 5 });
  assert.equal(agentSave.body.settings.auto_order, true);
  const turnedOff = await agent("POST", route, { auto_order: false });
  assert.equal(turnedOff.status, 403);
  assert.deepEqual(stored(), { auto_order: 1 });
});

test("a lunch day stores its payer, window and estimate", async (context) => {
  const { admin } = await setup(context);
  await saveSettings(admin, { payers: [workPayer] });
  const revision = await startWeek(admin);
  const lunch = {
    payer: "work",
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 2000,
  };
  const set = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "lunch",
    ...lunch,
  });
  assert.equal(set.status, 200);
  const monday = set.body.week.days[1];
  assert.deepEqual(
    [monday.budget_use, monday.lunch],
    ["lunch", { ...lunch, payer: "Work" }],
  );
  const moved = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision: set.body.week.revision,
    estimate_cents: 1500,
  });
  assert.deepEqual(moved.body.week.days[1].lunch.estimate_cents, 1500);
  assert.equal(moved.body.week.days[1].lunch.payer, "Work");
  const cleared = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision: moved.body.week.revision,
    budget_use: "groceries",
  });
  assert.deepEqual(
    [cleared.body.week.days[1].budget_use, cleared.body.week.days[1].lunch],
    ["groceries", null],
  );
});

test("a toss-up day whose payer cannot buy lunch is rejected and the day is unchanged", async (context) => {
  const { admin } = await setup(context);
  await saveSettings(admin, {
    payers: [workPayer, { ...homeCard, weekdays: ["tuesday"] }],
  });
  const revision = await startWeek(admin);
  const window = { start: "10:00", end: "11:00" };
  const day = (body: object, dayName = "2026-01-06") =>
    call(admin, "POST", "/api/plan/weeks/day", {
      day: dayName,
      revision,
      budget_use: "toss_up",
      estimate_cents: 1800,
      window,
      ...body,
    });
  const cases: [Awaited<ReturnType<typeof day>>, string, number][] = [
    [await day({ payer: "Home card" }), "payer_cannot_buy_lunch", 409],
    [
      await day({ payer: "Work" }, "2026-01-10"),
      "payer_weekday_not_allowed",
      409,
    ],
    [
      await day({ payer: "Work", window: { start: "12:00", end: "13:00" } }),
      "window_outside_payer",
      409,
    ],
    [await day({ payer: "Nobody" }), "unknown_payer", 400],
    [await day({ payer: "Work", estimate_cents: -5 }), "invalid_amount", 400],
    [await day({ payer: undefined }), "lunch_details_required", 400],
  ];
  for (const [result, code, status] of cases)
    assert.deepEqual([result.status, result.body], failure(code, status), code);
  const read = await call(admin, "GET", "/api/plan/weeks/2026-01-04");
  assert.equal(read.body.week.revision, revision);
  assert.deepEqual(
    read.body.week.days.map((row: { budget_use: string; lunch: unknown }) => [
      row.budget_use,
      row.lunch,
    ]),
    Array(7).fill(["none", null]),
  );
});

test("a payer a lunch day still uses cannot be removed or narrowed", async (context) => {
  const { admin } = await setup(context);
  await saveSettings(admin, { payers: [workPayer] });
  const revision = await startWeek(admin);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 2000,
  });
  for (const payers of [
    [],
    [{ ...workPayer, channels: ["groceries"] }],
    [{ ...workPayer, weekdays: ["tuesday"] }],
    [{ ...workPayer, windows: [{ start: "10:30", end: "11:30" }] }],
  ]) {
    const rejected = await saveSettings(admin, { payers });
    assert.deepEqual(
      [rejected.status, rejected.body],
      failure("payer_in_use", 409),
    );
  }
  const read = await call(admin, "GET", "/api/plan/settings");
  assert.deepEqual(read.body.payers, [workPayer]);
});

test("one person never reads or uses another's payers or auto_order", async (context) => {
  const { admin, member } = await setup(context);
  await saveSettings(admin, { payers: [workPayer], tip_percent: 15 });
  await call(admin, "POST", "/api/plan/settings/auto-order", {
    auto_order: true,
  });
  const read = await call(member, "GET", "/api/plan/settings");
  assert.deepEqual(
    [
      read.body.payers,
      read.body.settings.tip_percent,
      read.body.settings.auto_order,
    ],
    [[], 0, false],
  );
  const revision = await startWeek(member);
  const borrowed = await call(member, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 2000,
  });
  assert.deepEqual([borrowed.status, borrowed.body], failure("unknown_payer"));
  const own = await saveSettings(member, {
    payers: [{ ...workPayer, daily_cents: 1000 }],
  });
  assert.equal(own.body.payers[0].daily_cents, 1000);
  const adminRead = await call(admin, "GET", "/api/plan/settings");
  assert.deepEqual(adminRead.body.payers, [workPayer]);
});

test("a payer only past days used is archived on removal and its name can be reused", async (context) => {
  const { admin, setNow } = await setup(context);
  await saveSettings(admin, { payers: [workPayer] });
  const revision = await startWeek(admin);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 2000,
  });
  setNow("2026-01-12T12:00:00.000Z");
  const removed = await saveSettings(admin, { payers: [] });
  assert.deepEqual([removed.status, removed.body.payers], [200, []]);
  const past = await call(admin, "GET", "/api/plan/weeks/2026-01-04");
  assert.equal(past.body.week.days[1].lunch.payer, "Work");
  const reused = await saveSettings(admin, {
    payers: [{ ...workPayer, daily_cents: 1500 }],
  });
  assert.deepEqual(
    reused.body.payers.map(
      (payer: { daily_cents: number }) => payer.daily_cents,
    ),
    [1500],
  );
});

test("a lunch day whose payer row is missing fails the read instead of showing a blank name", async (context) => {
  const { admin, database } = await setup(context);
  await saveSettings(admin, { payers: [workPayer] });
  const revision = await startWeek(admin);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-05",
    revision,
    budget_use: "lunch",
    payer: "Work",
    window: { start: "10:00", end: "11:00" },
    estimate_cents: 2000,
  });
  database.pragma("foreign_keys = OFF");
  database.exec("DELETE FROM plan_payers");
  const read = await call(admin, "GET", "/api/plan/weeks/2026-01-04");
  assert.deepEqual([read.status, read.body], failure("internal", 500));
});

const groceryOrder = (
  revision: number,
  cents: number,
  payer = "Work",
  day = "2026-01-05",
) => ({
  day,
  revision,
  purpose: "groceries",
  payer,
  window: payer === "Work" ? workPayer.windows[0] : homeCard.windows[0],
  lines: [
    { name: "Rice", quantity: "1", estimate_cents: cents, freshness: "staple" },
  ],
});
const addOrder = (person: Requester, body: unknown) =>
  call(person, "POST", "/api/plan/orders", body);

test("a payer a live intent uses cannot be removed or narrowed, and a cancelled one only archives it", async (context) => {
  const { admin, member, database, setNow } = await setup(context);
  await saveSettings(member, { payers: [workPayer] });
  await saveSettings(admin, { payers: [workPayer] });
  const added = await addOrder(
    admin,
    groceryOrder(await startWeek(admin), 1400),
  );
  setNow("2026-01-05T09:00:00.000Z");
  for (const payers of [
    [],
    [{ ...workPayer, channels: ["lunch"] }],
    [{ ...workPayer, weekdays: ["tuesday"] }],
    [{ ...workPayer, windows: [{ start: "14:00", end: "16:00" }] }],
  ]) {
    const rejected = await saveSettings(admin, { payers });
    assert.deepEqual(
      [rejected.status, rejected.body],
      failure("payer_in_use", 409),
    );
  }
  await call(admin, "POST", "/api/plan/orders/cancel", {
    intent_id: added.body.intent.id,
    revision: added.body.revision,
  });
  const removed = await saveSettings(admin, { payers: [] });
  assert.deepEqual([removed.status, removed.body.payers], [200, []]);
  const archived = database
    .prepare(
      "SELECT count(*) AS archived_count FROM plan_payers WHERE archived_at IS NOT NULL",
    )
    .get();
  assert.deepEqual(archived, { archived_count: 1 });
  const memberRead = await call(member, "GET", "/api/plan/settings");
  assert.deepEqual(memberRead.body.payers, [workPayer]);
});

test("a lowered or newly set daily amount is rechecked against estimates from today on", async (context) => {
  const { admin, setNow } = await setup(context);
  const save = (work: number | null, home: number | null) =>
    saveSettings(admin, {
      payers: [
        { ...workPayer, daily_cents: work },
        { ...homeCard, daily_cents: home },
      ],
    });
  await save(2500, null);
  const revision = await startWeek(admin);
  const first = await addOrder(admin, groceryOrder(revision, 1400));
  const second = await addOrder(admin, groceryOrder(first.body.revision, 1000));
  const home = await addOrder(
    admin,
    groceryOrder(second.body.revision, 3000, "Home card", "2026-01-10"),
  );
  assert.equal(home.status, 201);
  for (const rejected of [await save(2000, null), await save(2500, 2500)])
    assert.deepEqual(
      [rejected.status, rejected.body],
      failure("day_budget_exceeded", 409),
    );
  await call(admin, "POST", "/api/plan/orders/cancel", {
    intent_id: home.body.intent.id,
    revision: home.body.revision,
  });
  assert.equal((await save(2500, 2500)).status, 200);
  assert.equal((await save(2400, 2500)).status, 200);
  setNow("2026-01-06T12:00:00.000Z");
  assert.equal((await save(1000, 2500)).status, 200);
});

test("a payer save is not blocked by a live intent that already fails its payer's stored rules", async (context) => {
  const { admin, database } = await setup(context);
  await saveSettings(admin, { payers: [workPayer, homeCard] });
  await addOrder(admin, groceryOrder(await startWeek(admin), 1400));
  database
    .prepare("UPDATE plan_payers SET groceries = 0 WHERE name = 'Work'")
    .run();
  const saved = await saveSettings(admin, {
    payers: [
      { ...workPayer, channels: ["lunch"] },
      { ...homeCard, daily_cents: 5000 },
    ],
  });
  assert.equal(saved.status, 200);
});
