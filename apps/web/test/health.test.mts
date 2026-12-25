import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadConfig } from "../../../packages/engine/src/config.ts";
import { cookie, fixture } from "../../../packages/engine/test/auth-support.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import * as health from "../src/health-api.ts";
import { planKey } from "../src/plan-api.ts";
import { accountKey } from "../src/settings-api.ts";
import { readToday, refreshToday, todayKey } from "../src/today-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { BodyCard, ConnectedSources } = await import("../src/health.tsx");
const { AccountSettings } = await import("../src/settings.tsx");
function withData(data: [readonly unknown[], unknown][], node: ReactElement) {
  const client = new QueryClient();
  for (const [key, value] of data) client.setQueryData(key, value);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, node),
  );
}
const oura = (connection: Partial<health.OuraConnection>) =>
  health.ouraSchema.parse({
    ...{ configured: true, status: "connected", credentials: "readable" },
    ...{ last_synced_at: null, ...connection },
  });
const renderOura = (
  connection: Partial<health.OuraConnection>,
  callbackResult: string | null = null,
) =>
  withData(
    [[health.ouraKey(1), oura(connection)]],
    createElement(ConnectedSources, {
      person: 1,
      timezone: "UTC",
      online: true,
      callbackResult,
    }),
  );

test("the Body card renders signals and no Oura card", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  for (const [path, body] of [
    ["/api/intake", { client_id: "example-food", name: "Meal", kcal: 200 }],
    ["/api/signals", { metric: "active_calories", value: 420 }],
  ] as const)
    assert.ok(
      (await fetch(path, { method: "POST", body: JSON.stringify(body) })).ok,
    );
  const today = await readToday(new AbortController().signal);
  const signals = await health.readSignals(
    today.day,
    new AbortController().signal,
  );
  const renderDay = (
    day: health.Signals,
    connection: Partial<health.OuraConnection> = { status: null },
  ) =>
    withData(
      [
        [todayKey(admin.user.id), today],
        [health.signalsKey(admin.user.id, today.day), day],
        [health.ouraKey(admin.user.id), oura(connection)],
      ],
      createElement(BodyCard, {
        person: admin.user.id,
        day: today.day,
        timezone: today.timezone,
        online: false,
      }),
    );
  assert.match(renderDay(signals), /Active calories<\/dt><dd>420 kcal</);
  const empty = renderDay({ ...signals, signals: [] });
  assert.match(empty, /<a href="\/settings">Connect a source in Settings</);
  assert.doesNotMatch(empty, /Connect Oura|Connected sources/);
  const blocked = renderDay(
    { ...signals, signals: [] },
    { status: "membership_required" },
  );
  assert.match(blocked, /Nothing logged/);
  assert.doesNotMatch(blocked, /href="\/settings"/);
});

test("connect starts the Oura flow at the authorization URL", async (context) => {
  const setup = fixture(context, {
    config: loadConfig({
      DATABASE_URL: ":memory:",
      TARE_OURA_CLIENT_ID: "invented-client",
      TARE_OURA_CLIENT_SECRET: "invented-secret",
      TARE_OURA_REDIRECT_URL: "https://tare.example.test/api/oura/callback",
      TARE_OURA_TOKEN_KEY: Buffer.alloc(32, 7).toString("base64"),
    }),
  });
  const session = cookie(await setup.signIn());
  const withCookie = (init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.set("Cookie", session);
    return { ...init, headers };
  };
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    setup.app.request(path, withCookie(init)),
  );
  const visited: string[] = [];
  await health.connectOura((url) => visited.push(url));
  const [url] = visited.map((href) => new URL(href));
  assert.equal(visited.length, 1);
  assert.equal(
    url?.href.split("?")[0],
    "https://cloud.ouraring.com/oauth/authorize",
  );
  assert.equal(url?.searchParams.get("client_id"), "invented-client");
  const disconnected = renderOura({ status: null, credentials: null });
  assert.match(disconnected, /<button[^>]*>Connect Oura</);
});

test("connected state shows the last-sync time", () => {
  const syncedAt = "2026-01-02T08:30:00.000Z";
  const shown = new Date(syncedAt).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const html = renderOura({ last_synced_at: syncedAt });
  assert.match(html, /Oura connected/);
  assert.ok(
    html.includes(`Last synced <time dateTime="${syncedAt}">${shown}<`),
  );
  assert.match(renderOura({}), /Not synced yet/);
  assert.equal(renderOura({ configured: false }), "");
});

test("membership and authorization errors render differently", () => {
  const membership = renderOura({ status: "membership_required" });
  assert.match(membership, /Oura membership required/);
  assert.doesNotMatch(membership, /Reconnect|button/);
  const authorization = renderOura({ status: "reconnect_required" });
  assert.match(authorization, /Oura sign-in expired.*Reconnect Oura/s);
  assert.doesNotMatch(authorization, /membership/);
});

test("a connect that shared no data asks to allow Daily on reconnect", () => {
  const html = renderOura({ status: "reconnect_required" }, "no_data");
  assert.match(html, /Allow Daily when you reconnect Oura.*Reconnect Oura/s);
  assert.doesNotMatch(html, /sign-in expired/);
});

test("a connection needing reconnect after a restore says so", () => {
  for (const status of ["connected", "membership_required"] as const)
    assert.match(
      renderOura({ status, credentials: "unreadable" }),
      /Oura needs reconnecting after a restore.*Reconnect Oura/s,
    );
});

test("a failed Oura read shows an error, not a connection state", () => {
  const client = new QueryClient();
  client
    .getQueryCache()
    .build(client, { queryKey: health.ouraKey(1) })
    .setState({ status: "error", error: new Error("Unavailable") });
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ConnectedSources, {
        person: 1,
        timezone: "UTC",
        online: false,
      }),
    ),
  );
  assert.match(html, /role="alert">Couldn’t load Oura</);
  assert.doesNotMatch(html, /Connect Oura|Oura connected/);
});

test("two sources for one metric render only the preferred one, except burn, with why-lines", () => {
  const day = "2026-01-02";
  const steps = { metric: "steps", unit: "count" } as const;
  const burn = { metric: "active_calories", unit: "kcal" } as const;
  const burnLine = "Burn 640 kcal, above your usual 430. You logged a workout.";
  const html = withData(
    [
      [
        health.signalsKey(1, day),
        health.signalsSchema.parse({
          day,
          activities: [],
          habits: [],
          signals: [
            { ...steps, value: 750, source: "manual", why: [] },
            { ...steps, value: 800, source: "oura", why: [] },
            { metric: "hrv", unit: "ms", value: 41, source: "agent", why: [] },
            { metric: "hrv", unit: "ms", value: 45, source: "oura", why: [] },
            { ...burn, value: 640, source: "manual", why: [burnLine] },
            { ...burn, value: 305, source: "oura", why: [] },
          ],
        }),
      ],
    ],
    createElement(BodyCard, { person: 1, day, online: false }),
  );
  assert.match(html, /aria-label="Body"/);
  assert.match(
    html,
    /<dt>HRV<\/dt><dd>45 ms<\/dd><dd class="source">Oura<.*<dt>Steps<\/dt><dd>750<\/dd><dd class="source">Manual</s,
  );
  assert.doesNotMatch(html, /800|41 ms|Agent/);
  assert.match(
    html,
    new RegExp(
      `<dt>Active calories</dt><dd>640 kcal</dd><dd class="source">Manual</dd><dd class="why">${burnLine}</dd>.*` +
        `<dt>Active calories</dt><dd>305 kcal</dd><dd class="source">Oura</dd></div>`,
      "s",
    ),
  );
});

test("Oura scores render in order, with whole minutes and the stress category as text", () => {
  const oura = (
    metric: string,
    unit: string,
    value: number,
    label?: string,
  ) => ({ metric, unit, value, source: "oura", label, why: [] });
  const response = (...signals: unknown[]) => ({
    day: "2026-01-02",
    activities: [],
    habits: [],
    signals,
  });
  const rows = health.bodyRows(
    health.signalsSchema.parse(
      response(
        oura("stress_summary", "category", 2, "stressful"),
        oura("stress_high", "minutes", 90.5),
        oura("sleep_score", "score", 81),
      ),
    ).signals,
  );
  assert.deepEqual(
    rows.map(
      (entry) =>
        `${health.metricLabels[entry.metric]} ${health.signalText(entry)}`,
    ),
    ["Sleep score 81", "High stress 91 min", "Stress summary Stressful"],
  );
  assert.ok(
    !health.signalsSchema.safeParse(
      response(oura("stress_summary", "category", 2)),
    ).success,
  );
});

test("water renders as a whole-day total in ml", () => {
  const day = "2026-01-02";
  const water = { metric: "water", unit: "ml", value: 750, why: [] };
  const response = {
    day,
    activities: [],
    habits: [],
    signals: [{ ...water, source: "agent" }],
  };
  const html = withData(
    [[health.signalsKey(1, day), health.signalsSchema.parse(response)]],
    createElement(BodyCard, { person: 1, day, online: false }),
  );
  assert.match(html, /<dt>Water<\/dt><dd>750 ml<\/dd>/);
});

test("settings renders the Oura connection states", () => {
  const account = {
    ...{ id: 1, username: "example-person", timezone: "UTC" },
    ...{ day_start_hour: 4, is_admin: false },
  };
  const html = withData(
    [
      [accountKey(1), account],
      [health.ouraKey(1), oura({ status: "reconnect_required" })],
    ],
    createElement(AccountSettings, {
      session: { mode: "fallback", user: account },
      online: true,
    }),
  );
  assert.match(html, /id="settings".*Connected sources.*Reconnect Oura/s);
});

test("a page restored from the back-forward cache resets connect", () => {
  const page = new EventTarget();
  let resets = 0;
  const stop = health.onPageRestored(page, () => resets++);
  const show = (persisted: boolean) =>
    page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  show(false);
  assert.equal(resets, 0);
  show(true);
  assert.equal(resets, 1);
  stop();
  show(true);
  assert.equal(resets, 1);
});

const activityDay = "2026-01-02";
const set = {
  ...{ set_index: 1, exercise: "Goblet squat", set_type: "working" },
  ...{ reps: 8, load: 50, load_unit: "lb", load_kg: 22.68 },
  ...{ duration_seconds: null, rir_low: 3, rir_high: 4, notes: null },
  client_set_id: "first-set",
};
const workout = {
  ...{ id: 7, timing: "exact", started_at: "2026-01-02T18:00:00.000Z" },
  ...{ day: activityDay, duration_minutes: 60, kind: "strength" },
  ...{ category: "strength", calories: 310, notes: null, source: "manual" },
  ...{ tracker: { id: 8, source: "oura" }, sets: [set] },
  client_id: "sample-workout",
};
const dateOnly = {
  ...workout,
  ...{ id: 9, timing: "date_only", started_at: null, duration_minutes: null },
  ...{ calories: null, tracker: null, sets: [], client_id: null },
};
const ouraWalk = {
  ...workout,
  ...{ id: 10, kind: "walk", category: "cardio", source: "oura" },
  ...{ tracker: null, sets: [], client_id: null },
};
const habit = {
  ...{ habit_key: "evening_alcohol", amount: 2, note: null },
  ...{ source: "manual", updated_at: "2026-01-02T22:00:00.000Z" },
};
const dayResponse = {
  day: activityDay,
  signals: [],
  activities: [
    workout,
    dateOnly,
    ouraWalk,
    { ...ouraWalk, id: 11, kind: "yoga", category: "other" },
  ],
  habits: [habit],
};
const renderBody = (response: unknown) =>
  withData(
    [[health.signalsKey(1, activityDay), health.signalsSchema.parse(response)]],
    createElement(BodyCard, { person: 1, day: activityDay, online: true }),
  );

test("the client schema keeps sets, trackers and habit notes and accepts a null start and duration", () => {
  assert.deepEqual(health.signalsSchema.parse(dayResponse), dayResponse);
});

test("editing Body sets keeps each client set ID", () => {
  const sets = [
    set,
    { ...set, client_set_id: "second-set" },
    { ...set, client_set_id: null },
  ];
  assert.deepEqual(
    sets
      .map(health.setRow)
      .map((row) => health.setInput({ ...row, reps: "10" }).client_set_id),
    ["first-set", "second-set", null],
  );
});

test("a paired workout shows once with its sets, and a date-only session shows time not recorded", () => {
  const html = renderBody(dayResponse);
  assert.equal(html.match(/<strong>strength</g)?.length, 2);
  assert.match(
    html,
    /6:00\sPM · 60 min · 310 kcal · Manual \+ Oura.*<li>Goblet squat 8 × 50 lb<\/li>.*Edit sets.*Delete strength/s,
  );
  assert.match(
    html,
    /<strong>strength<\/strong><span>Time not recorded · Manual/,
  );
  assert.match(html, /<strong>walk<\/strong>.*Add sets.*<strong>yoga/s);
  assert.equal(html.match(/Add sets/g)?.length, 1);
  assert.doesNotMatch(html, /Delete walk/);
  assert.match(html, /<strong>Evening alcohol<\/strong><span>2 · Manual/);
});

test("an empty day says nothing is logged and its log forms stay closed until tapped", () => {
  const html = renderBody({ ...dayResponse, activities: [], habits: [] });
  assert.match(html, /Nothing logged/);
  for (const control of ["Sauna", "Cold plunge", "Log habit", "Log workout"])
    assert.match(html, new RegExp(`<button[^>]*>(<svg.*?</svg>)?${control}<`));
  assert.doesNotMatch(html, /<form|<input|Minutes/);
});

test("signals still loading show placeholder tiles online and nothing offline", () => {
  const render = (online: boolean) =>
    withData(
      [],
      createElement(BodyCard, { person: 1, day: activityDay, online }),
    );
  const loading = render(true);
  assert.match(loading, /aria-busy="true"/);
  assert.equal(loading.match(/class="signal-tile"/g)?.length, 4);
  assert.match(loading, /Recovery.*Workouts.*Habits/s);
  assert.equal(render(false), "");
});

test("a quick-logged sauna appears in the day and today, plan and signals refresh", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const today = await readToday(new AbortController().signal);
  const client = new QueryClient();
  const keys = [
    todayKey(admin.user.id),
    planKey(admin.user.id),
    health.signalsKey(admin.user.id, today.day),
  ];
  for (const key of keys) client.setQueryData(key, {});
  await health.withClientId(health.logActivity)({
    kind: "sauna",
    started_at: `${today.day}T12:00:00.000Z`,
    duration_minutes: 20,
  });
  await refreshToday(client, admin.user.id);
  assert.deepEqual(
    keys.map((key) => client.getQueryState(key)?.isInvalidated),
    [true, true, true],
  );
  const day = await health.readSignals(today.day, new AbortController().signal);
  assert.deepEqual(
    day.activities.map((entry) => [entry.kind, entry.category]),
    [["sauna", "sauna"]],
  );
});

test("a retried hand-entered workout sends the same client id and stores one session", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const sent: string[] = [];
  let failNext = true;
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, init: RequestInit) => {
      if (init.method === "POST")
        sent.push(JSON.parse(String(init.body)).client_id);
      const response = await admin.request(path, init);
      if (failNext && init.method === "POST") {
        failNext = false;
        throw new TypeError("Network error");
      }
      return response;
    },
  );
  const today = await readToday(new AbortController().signal);
  const send = health.withClientId(health.logActivity);
  const entry = {
    ...{ timing: "date_only", day: today.day, kind: "strength" },
    sets: [{ exercise: "Row", reps: 10, load: 20, load_unit: "kg" }],
  };
  await assert.rejects(send(entry), TypeError);
  await send(entry);
  await send({ ...entry, kind: "walk" });
  assert.equal(sent[0], sent[1]);
  assert.notEqual(sent[1], sent[2]);
  const day = await health.readSignals(today.day, new AbortController().signal);
  assert.deepEqual(
    day.activities.map((entry) => [entry.kind, entry.sets.length]),
    [
      ["strength", 1],
      ["walk", 1],
    ],
  );
});

test("a habit note is logged and undone", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const today = await readToday(new AbortController().signal);
  const habits = async () =>
    (await health.readSignals(today.day, new AbortController().signal)).habits;
  await health.logHabit({
    habit_key: "late_caffeine",
    day: today.day,
    amount: 1,
  });
  assert.deepEqual(
    (await habits()).map((note) => [note.habit_key, note.amount]),
    [["late_caffeine", 1]],
  );
  await health.deleteHabit(today.day, "late_caffeine");
  assert.deepEqual(await habits(), []);
});

test("Body adds up water from every source and keeps one for other metrics", () => {
  const row = (metric: "water" | "steps", value: number, source: string) => ({
    ...{ metric, value, source, unit: "ml", why: [] },
  });
  const rows = health.bodyRows([
    row("water", 250, "agent"),
    row("water", 500, "waterh"),
    row("steps", 10, "agent"),
    row("steps", 20, "manual"),
  ]);
  assert.deepEqual(
    rows.map((entry) => [entry.metric, entry.value, entry.source]),
    [
      ["steps", 20, "manual"],
      ["water", 750, "agent+waterh"],
    ],
  );
  assert.equal(health.sourceLabel("agent+waterh"), "Agent + WaterH");
});
