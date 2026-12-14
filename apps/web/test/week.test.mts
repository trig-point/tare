import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  call,
  passingWeek,
  weekRevision,
} from "../../../packages/engine/test/support/submit-week.ts";
import { dayName } from "../src/goals-api.ts";
import { readWeekView, weekViewKey } from "../src/week-api.ts";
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
