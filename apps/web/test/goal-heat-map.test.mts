import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { upsertSignal } from "../../../packages/engine/src/queries/upsert-signal.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { goalRange, goalShade, goalsQuery } from "../src/goals-api.ts";
import { refreshToday } from "../src/today-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { GoalHeatMap } = await import("../src/goal-heat-map.tsx");

test("the grid reads the engine's goal days and marks a day with every goal met", async (context) => {
  const now = new Date("2026-01-01T10:00:00.000Z");
  const { admin, database } = await twoUsers(context, "fallback", {
    clock: { now: () => now },
  });
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    admin.request(path, init),
  );
  upsertSignal(database, {
    ...{ user_id: admin.user.id, day: "2026-01-01", metric: "water" },
    ...{ value: 500, source: "agent", updated_at: now.toISOString() },
  });
  const query = goalsQuery(admin.user.id, "2026-01-01");
  const days = await query.queryFn({ signal: new AbortController().signal });
  assert.equal(days.length, 25 * 7 + 4);
  const client = new QueryClient();
  client.setQueryData(query.queryKey, days);
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(GoalHeatMap, {
        person: admin.user.id,
        today: "2026-01-01",
        online: false,
      }),
    ),
  );
  assert.equal(html.match(/<button/g)?.length, days.length);
  assert.equal(html.match(/data-complete/g)?.length, 1);
  assert.match(
    html,
    /aria-label="Thu, Jan 1: 1 of 1 goals met" aria-pressed="true"/,
  );
  assert.match(
    html,
    /aria-label="Wed, Dec 31: 0 of 1 goals met" aria-pressed="false"/,
  );
  assert.match(html, /aria-label="Met".*Water/s);

  await refreshToday(client, admin.user.id);
  assert.equal(client.getQueryState(query.queryKey)?.isInvalidated, true);
});

test("goal ranges start on a Monday and shades grow with the share met", () => {
  assert.deepEqual(goalRange("2026-01-04"), {
    from: "2025-07-07",
    to: "2026-01-04",
  });
  assert.deepEqual(goalRange("2026-01-05").from, "2025-07-14");
  const day = (met: boolean[]) => ({
    day: "2026-01-01",
    goals: met.map((value) => ({ goal: "water", label: "Water", met: value })),
  });
  const shades = [
    [],
    [false, false],
    [true, false, false, false, false],
    [true, true, true, false, false],
    [true, true],
  ].map((met) => {
    const { level, complete } = goalShade(day(met));
    return [level, complete];
  });
  assert.deepEqual(shades, [
    [0, false],
    [0, false],
    [1, false],
    [3, false],
    [4, true],
  ]);
});
