import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setup } from "../../../packages/engine/test/support/prep-batch.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "../../../packages/engine/test/support/submit-week.ts";
import { dayName } from "../src/goals-api.ts";
import {
  openWeeksKey,
  readOpenWeeks,
  readWeekView,
  weekViewKey,
} from "../src/week-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { Week } = await import("../src/week.tsx");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const signal = new AbortController().signal;

async function render(
  person: number,
  path: string,
  seeds: [readonly unknown[], unknown][],
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  for (const [key, data] of seeds) client.setQueryData(key, data);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => createElement(Week, { person, online: true }),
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

test("a failing Thursday shows its totals and reason", async (context) => {
  const { admin } = await passingWeek(context);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-08",
    free: false,
    revision: await weekRevision(admin),
  });
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), view],
  ]);
  const thursday = html.slice(html.indexOf(dayName("2026-01-08")));
  assert.match(thursday, /Protein 0 g/);
  assert.match(thursday, /Protein is short/);
  assert.match(thursday, /A slot is empty/);
  assert.equal(html.match(/Protein is short/g)?.length, 1);
});

test("a person with no open week is told no week is planned", async (context) => {
  const { member } = await passingWeek(context);
  context.mock.method(globalThis, "fetch", member.request);
  const view = await readWeekView(undefined, signal);
  const html = await render(member.user.id, "/week", [
    [weekViewKey(member.user.id, undefined), view],
  ]);
  assert.match(html, /No week is planned/);
});

test("a planned week shows its days, items and draft state", async (context) => {
  const { admin } = await passingWeek(context);
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), view],
  ]);
  const monday = html.slice(html.indexOf(dayName("2026-01-05")));
  assert.match(monday, /Example plate × 2/);
  assert.match(monday, /Pass/);
  assert.match(html, /Draft/);
  assert.doesNotMatch(html, /Open approval question/);
});

test("a submitted week links to its open approval question", async (context) => {
  const { admin } = await passingWeek(context);
  await submit(admin, await weekRevision(admin), weekStart);
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), view],
  ]);
  assert.match(html, /Waiting for your approval/);
  assert.match(html, /<a[^>]*href="\/questions"[^>]*>Open approval question/);
});

test("the week switch lists each open week and marks the chosen one", async (context) => {
  const { admin, setNow } = await passingWeek(context);
  setNow("2026-01-06T12:00:00.000Z");
  await call(admin, "POST", "/api/plan/weeks", { start: "2026-01-11" });
  context.mock.method(globalThis, "fetch", admin.request);
  const person = admin.user.id;
  const html = await render(person, "/week?start=2026-01-11", [
    [openWeeksKey(person), await readOpenWeeks(signal)],
    [
      weekViewKey(person, "2026-01-11"),
      await readWeekView("2026-01-11", signal),
    ],
  ]);
  const links = [...html.matchAll(/<a[^>]*href="(\/week[^"]*)"[^>]*>/g)];
  assert.deepEqual(
    links.map((link) => link[1]),
    ["/week?start=2026-01-04", "/week?start=2026-01-11"],
  );
  assert.doesNotMatch(links[0]?.[0] ?? "", /aria-current/);
  assert.match(links[1]?.[0] ?? "", /aria-current="page"/);
  assert.match(html, new RegExp(`${dayName("2026-01-11")} to`));
});

test("a week whose days pass but whose order fails shows the order's reason", async (context) => {
  const { admin } = await passingWeek(context);
  const payer = {
    name: "Work",
    daily_cents: 2500,
    weekdays: ["monday"],
    windows: [{ start: "10:00", end: "11:30" }],
    delivery: "work",
    channels: ["groceries"],
  };
  await call(admin, "POST", "/api/plan/settings", { payers: [payer] });
  const added = await call(admin, "POST", "/api/plan/orders", {
    day: "2026-01-05",
    revision: await weekRevision(admin),
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      {
        name: "Chicken",
        quantity: "1",
        estimate_cents: 900,
        freshness: "fresh",
        keep_days: 2,
        freeze_on_arrival: false,
      },
    ],
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), view],
  ]);
  const monday = html.slice(
    html.indexOf(dayName("2026-01-05")),
    html.indexOf(dayName("2026-01-06")),
  );
  assert.match(monday, /Pass/);
  assert.match(monday, /Order too early: Chicken/);
  assert.match(html, /Week fails its checks/);
});

test("a batch shows its inputs as a cooking list in household measures", async (context) => {
  const { admin, batch } = await setup(context);
  assert.equal((await batch()).status, 201);
  context.mock.method(globalThis, "fetch", admin.request);
  const html = await render(admin.user.id, "/week", [
    [
      weekViewKey(admin.user.id, undefined),
      await readWeekView(undefined, signal),
    ],
  ]);
  assert.match(html, /900 g Example chicken/);
  assert.match(html, /1 1\/4 cup dry Example rice/);
});
