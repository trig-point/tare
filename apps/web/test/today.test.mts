import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { formatBodyWeight } from "../src/body-units.ts";
import { markHoliday, unmarkHoliday } from "../src/days-api.ts";
import { loggedByReference } from "../src/food-api.ts";
import { OutboxReplay } from "../src/outbox-replay.ts";
import { openOutboxStore } from "../src/outbox-store.ts";
import { questionsKey } from "../src/questions-api.ts";
import {
  changeIntake,
  changeWeight,
  enqueueWeight,
  intakeChanges,
  intakeSchema,
  nutrients,
  readToday,
  settledSince,
  todayKey,
} from "../src/today-api.ts";
import "fake-indexeddb/auto";
import { test } from "./support.mts";
import "./tsx.mts";

const { Today } = await import("../src/today.tsx");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
async function setup(context: TestContext) {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    admin.request(path, init),
  );
  const response = await admin.request("/api/intake", {
    method: "POST",
    body: JSON.stringify({
      client_id: "example-food",
      name: "Example meal",
      kcal: 200,
      protein_g: 10,
      carbs_g: 20,
      fat_g: 5,
      fiber_g: 3,
    }),
  });
  assert.equal(response.status, 201);
  const { entry } = await response.json();
  return {
    person: admin.user,
    entry,
    read: () => readToday(new AbortController().signal),
  };
}
async function render(
  person: { id: number; username: string },
  data: Awaited<ReturnType<typeof readToday>> | undefined,
  records: Parameters<typeof Today>[0]["records"] = [],
  questions?: unknown[],
  units?: Parameters<typeof Today>[0]["units"],
  path = "/",
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  if (data) client.setQueryData(todayKey(person.id), data);
  else
    client
      .getQueryCache()
      .build(client, { queryKey: todayKey(person.id) })
      .setState({ status: "error", error: new Error("Unavailable") });
  if (questions) client.setQueryData(questionsKey(person.id), questions);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () =>
        createElement(Today, {
          person,
          records,
          online: false,
          units,
          replay: {} as OutboxReplay, // Static markup never taps.
        }),
    }),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RouterProvider, { router }),
    ),
  );
}
test("today renders engine totals and provenance", async (context) => {
  const setupData = await setup(context);
  const html = await render(setupData.person, await setupData.read());
  for (const pair of [
    /Calories<\/dt><dd>200</,
    /Protein \(g\)<\/dt><dd>10</,
    /Carbs \(g\)<\/dt><dd>20</,
    /Fat \(g\)<\/dt><dd>5</,
    /Fiber \(g\)<\/dt><dd>3</,
  ])
    assert.match(html, pair);
  assert.match(html, /Example meal.*estimated/s);
  assert.match(html, /Calories left.*Unknown.*Protein left.*Unknown/s);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*>Food</);
  const workoutDay = await setupData.read();
  const workoutHtml = await render(
    setupData.person,
    workoutDay,
    [],
    undefined,
    undefined,
    `/?workout=${workoutDay.day}:upper_a`,
  );
  assert.match(workoutHtml, /role="tab"[^>]*aria-selected="true"[^>]*>Body</);
  assert.doesNotMatch(
    await render(setupData.person, await setupData.read(), [], []),
    /questions/,
  );
  for (const [questions, label] of [
    [[{}], "1 question"],
    [[{}, {}], "2 questions"],
  ] as const)
    assert.match(
      await render(
        setupData.person,
        await setupData.read(),
        [],
        [...questions],
      ),
      new RegExp(`href="/questions"[^>]*>${label}<`),
    );
  const rounded = await setupData.read();
  rounded.totals.kcal.total = 220.00000000000003;
  const meal = rounded.entries[0];
  assert.ok(meal);
  meal.kcal = 220.00000000000003;
  meal.source = "off";
  const roundedHtml = await render(setupData.person, rounded);
  assert.match(roundedHtml, /Calories<\/dt><dd>220</);
  assert.match(roundedHtml, /220 kcal/);
  assert.match(roundedHtml, /Open Food Facts/);
  assert.doesNotMatch(roundedHtml, /Target changed/);
  rounded.target_notice = {
    id: 1,
    old_kcal: 2100,
    old_protein_g: 112,
    new_kcal: 1820,
    new_protein_g: 140,
  };
  assert.match(
    await render(setupData.person, rounded),
    /Target changed.*>2,100 → 1,820<\/span> kcal.*>112 → 140<\/span> g protein/s,
  );
});
test("unknown totals are incomplete; missing and malformed responses fail", async (context) => {
  const setupData = await setup(context);
  await changeIntake(setupData.entry.id, { kcal: null });
  assert.match(
    await render(setupData.person, await setupData.read()),
    /0 \+ Incomplete/,
  );
  const error = await render(setupData.person, undefined);
  assert.match(error, /Couldn’t load today/);
  assert.doesNotMatch(error, /Loading\.\.\.|Today unavailable offline/);
  for (const body of [{}]) {
    context.mock.method(globalThis, "fetch", async () => Response.json(body));
    await assert.rejects(setupData.read());
  }
});
test("queued weights preserve measured time and refresh only after settlement", async (context) => {
  const store = await openOutboxStore({ name: `today-${crypto.randomUUID()}` });
  const replay = new OutboxReplay({
    store,
    online: () => false,
    channel: null,
    events: null,
  });
  context.after(async () => {
    await replay.close();
    store.close();
  });
  const person = { id: 1, username: "example-person" };
  await store.cacheSession(0, { user: person, mode: "fallback" });
  for (const value of ["", "0"])
    await assert.rejects(enqueueWeight(replay, person, value));
  await enqueueWeight(replay, person, "70");
  await enqueueWeight(replay, person, "227.5", "", "imperial");
  const entries = await store.entries(1);
  const entry = entries.find((record) => record.body.weight_kg === 70);
  const imperial = entries.find((record) => record !== entry);
  assert.equal(imperial?.body.weight_kg, 227.5 * 0.45359237);
  assert.equal(
    formatBodyWeight(Number(imperial?.body.weight_kg), "imperial"),
    "227.5",
  );
  assert.ok(entry && typeof entry.body.measured_at === "string");
  assert.deepEqual(
    [entry.kind, entry.body.weight_kg, entry.state],
    ["weight", 70, "pending"],
  );
  const snapshot = await replay.snapshot();
  assert.equal(snapshot.type, "ready");
  if (snapshot.type !== "ready") throw new Error("Queue unavailable");
  const first = settledSince(new Set(), snapshot, person.id);
  assert.equal(first.settled, false);
  assert.equal(
    settledSince(
      first.pending,
      {
        ...snapshot,
        records: [],
        last_pass: { type: "retry", person_id: person.id, session_version: 1 },
      },
      person.id,
    ).settled,
    true,
  );
  assert.deepEqual(
    [...settledSince(new Set(), snapshot, person.id + 1).pending],
    [],
  );
});
test("pending markers are shown without duplicate synced entries", async (context) => {
  const setupData = await setup(context);
  const data = await setupData.read();
  const pending = {
    seq: 1,
    client_id: "pending-weight",
    kind: "weight" as const,
    person_id: setupData.person.id,
    body: { weight_kg: 70 },
    state: "pending" as const,
    revision: 0,
  };
  for (const [units, label] of [
    ["metric", /70 kg/],
    ["imperial", /154\.3 lb/],
  ] as const)
    assert.match(
      await render(setupData.person, data, [pending], undefined, units),
      new RegExp(`${label.source}.*Pending`, "s"),
    );
  data.weights.push({
    id: 1,
    client_id: pending.client_id,
    weight_kg: 70.04,
    body_fat_pct: null,
    measured_at: "2026-01-02T12:00:00.000Z",
    source: null,
  });
  const synced = await render(setupData.person, data, [pending]);
  assert.doesNotMatch(synced, /Manual/);
  assert.match(synced, /<strong>70 kg<\/strong>/);
  assert.match(
    await render(setupData.person, data, [pending], undefined, "imperial"),
    /<strong>154\.4 lb<\/strong>/,
  );
  assert.ok(
    synced.includes(
      new Date(data.weights[0]?.measured_at ?? "").toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
        timeZone: data.timezone,
        timeZoneName: "short",
      }),
    ),
  );
  assert.doesNotMatch(synced, />Pending</);
});

test("today counts a queued card confirmation until the meal appears", async (context) => {
  const setupData = await setup(context);
  const today = await setupData.read();
  today.target = {
    status: "ready",
    kcal: 2000,
    base_kcal: 2000,
    protein_g: 100,
    protein_low_g: null,
    lean_scan_day: null,
    basis: "live_formula",
    adaptive: { status: "learning" },
    bonus: {
      status: "no_source",
      kcal: 0,
      capped: false,
      mode: "same-day",
      day: today.day,
      source: null,
      burn_kcal: null,
      average_kcal: null,
      last_synced_at: null,
    },
  };
  today.remaining = { kcal: 1800, protein_g: 90 };
  today.kcal_range = { low: 180, high: 220 };
  const rowId = "0eaf7279-f5d9-4e20-b98f-9beec622f04e";
  const dishKey = crypto.randomUUID();
  const queued = {
    seq: 1,
    client_id: "example-confirm",
    person_id: setupData.person.id,
    kind: "card_confirm" as const,
    state: "pending" as const,
    revision: 0,
    body: {
      chat_id: 1,
      card_revision: 1,
      day: today.day,
      dish_key: dishKey,
      rows: [{ id: rowId, name: "Example dish", kcal: 100, dish: true }],
      eaten_at: "2026-01-01T06:00:00.000Z",
    },
  };
  const pendingHtml = await render(setupData.person, today, [queued]);
  assert.match(pendingHtml, /300<\/span> eaten/);
  assert.match(pendingHtml, /280 to 320 kcal<\/span> eaten/);
  assert.match(
    pendingHtml,
    /Calories<\/th><td>2,000 kcal<\/td><td>300<\/td><td>1,700 kcal/,
  );
  assert.match(pendingHtml, /Example dish<\/strong>.*Pending/s);
  const saved = {
    ...today,
    entries: today.entries.map((entry) => ({
      ...entry,
      meal_client_id: dishKey,
    })),
  };
  const savedHtml = await render(setupData.person, saved, [queued]);
  assert.match(savedHtml, /200<\/span> eaten/);
  assert.doesNotMatch(savedHtml, /Example dish<\/strong>.*Pending/s);
  const unknown = {
    ...queued,
    body: { ...queued.body, rows: [{ ...queued.body.rows[0], kcal: null }] },
  };
  assert.doesNotMatch(
    await render(setupData.person, today, [unknown]),
    /\d+ to \d+ kcal<\/span> eaten/,
  );
});
test("edit updates totals and weight values", async (context) => {
  const setupData = await setup(context);
  assert.equal(setupData.entry.food_id, 1);
  assert.equal(loggedByReference(setupData.entry), false);
  await changeIntake(setupData.entry.id, { kcal: 250 });
  assert.equal((await setupData.read()).totals.kcal.total, 250);
  const response = await fetch("/api/weights", {
    method: "POST",
    body: JSON.stringify({ client_id: "example-weight", weight_kg: 70 }),
  });
  const { entry } = await response.json();
  await changeWeight(entry.id, { weight_kg: 71 });
  assert.equal((await setupData.read()).weights[0]?.weight_kg, 71);
});
test("delete updates totals and removes weights; empty days render", async (context) => {
  const setupData = await setup(context);
  await changeIntake(setupData.entry.id);
  const response = await fetch("/api/weights", {
    method: "POST",
    body: JSON.stringify({ client_id: "example-weight", weight_kg: 70 }),
  });
  const { entry } = await response.json();
  await changeWeight(entry.id);
  const data = await setupData.read();
  assert.equal(data.totals.kcal.total, 0);
  assert.deepEqual(data.weights, []);
  assert.match(await render(setupData.person, data), /No food entries/);
});

test("intake changes preserve label claims and clear only exceeded calorie bounds", async (context) => {
  const { entry } = await setup(context);
  const original = {
    ...entry,
    provenance: "label" as const,
    source: "Example box",
    kcal_low: 180,
    kcal_high: 220,
  };
  const values = Object.fromEntries(
    nutrients.map((key) => [key, String(original[key])]),
  );
  const cases: [Record<string, string>, Record<string, unknown>][] = [
    [{}, {}],
    [
      { protein_g: "11" },
      { protein_g: 11, provenance: "label", source: "Example box" },
    ],
    [
      { kcal: "250" },
      {
        kcal: 250,
        kcal_low: null,
        kcal_high: null,
        provenance: "label",
        source: "Example box",
      },
    ],
    [
      { kcal: "210" },
      { kcal: 210, provenance: "label", source: "Example box" },
    ],
  ];
  for (const [patch, expected] of cases)
    assert.deepEqual(
      intakeChanges(original, { ...values, ...patch }),
      expected,
    );
});

test("intake tag bits normalize before a sparse edit", async (context) => {
  const { entry: original } = await setup(context);
  for (const [stored, checked] of [
    [0, false],
    [1, true],
  ] as const) {
    const entry = intakeSchema.parse({ ...original, eating_out: stored });
    const values = Object.fromEntries(
      nutrients.map((key) => [key, entry[key]?.toString() ?? ""]),
    );
    assert.equal(entry.eating_out, checked);
    assert.deepEqual(intakeChanges(entry, values, checked), {});
    assert.deepEqual(intakeChanges(entry, values, !checked), {
      eating_out: !checked,
    });
  }
});

test("the switch blocks enabling an ineligible tag and allows clearing it", async () => {
  const { EatingOutSwitch } = await import("../src/eating-out.tsx");
  const markup = (checked: boolean) =>
    renderToStaticMarkup(
      createElement(EatingOutSwitch, {
        checked,
        eligible: false,
        onChange: () => undefined,
      }),
    );
  assert.match(markup(false), /<button[^>]* disabled=""/);
  assert.doesNotMatch(markup(true), /<button[^>]* disabled=""/);
});

test("a day with a range shows it beside an unchanged calories left", async (context) => {
  const setupData = await setup(context);
  const data = await setupData.read();
  data.remaining.kcal = 1500;
  const plain = await render(setupData.person, data);
  assert.doesNotMatch(plain, /\d to \d|shift your average/);
  Object.assign(data.entries[0] ?? {}, { kcal_low: 150, kcal_high: 1250 });
  data.kcal_range = { low: 1150, high: 2250 };
  data.rough_day_kcal = 12.4;
  const ranged = await render(setupData.person, data);
  for (const shown of [
    /1,150 to 2,250 kcal<\/span> eaten/,
    /150 to 1,250 kcal/,
    /average by.*>12</,
  ])
    assert.match(ranged, shown);
  for (const html of [plain, ranged]) assert.match(html, />1,500</);
});

test("today offers Holiday, then shows the mark and its undo", async (context) => {
  const { person, read } = await setup(context);
  const before = await render(person, await read());
  assert.match(before, />Holiday<\/button>/);
  const { day } = await read();
  await markHoliday(day, 3000);
  const marked = await render(person, await read());
  assert.match(marked, /<strong>Holiday<\/strong>/);
  assert.match(marked, /aria-label="Undo holiday"/);
  await unmarkHoliday(day);
  assert.deepEqual(
    (await read()).entries.map((entry) => entry.name),
    ["Example meal"],
  );
});
