import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { upsertSignal } from "../../../packages/engine/src/queries/upsert-signal.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import {
  dayName,
  goalRange,
  goalShade,
  goalsQuery,
  stepDay,
} from "../src/goals-api.ts";
import { refreshToday } from "../src/today-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { GoalHeatMap } = await import("../src/goal-heat-map.tsx");

test("a day with no goals is named Holiday", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const client = new QueryClient();
  const query = goalsQuery(admin.user.id, "2026-01-01");
  client.setQueryData(query.queryKey, [{ day: "2026-01-01", goals: [] }]);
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
  assert.match(html, /· Holiday</);
  assert.doesNotMatch(html, /0 of 0/);
});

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
  const render = (online: boolean) =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(GoalHeatMap, {
          person: admin.user.id,
          today: "2026-01-01",
          online,
        }),
      ),
    );
  assert.match(render(true), /aria-label="Daily goals" aria-busy="true"/);
  client.setQueryData(query.queryKey, days);
  const html = render(false);
  assert.equal(html.match(/data-slot="goal-day"/g)?.length, days.length);
  assert.equal(html.match(/data-complete/g)?.length, 1);
  // Only the chosen day, today by default, is in the Tab order.
  assert.equal(html.match(/tabindex="0"/g)?.length, 1);
  assert.match(
    html,
    new RegExp(
      `tabindex="0" aria-label="${dayName("2026-01-01")}: 1 of 1 goals met" aria-pressed="true"`,
    ),
  );
  assert.match(
    html,
    new RegExp(
      `tabindex="-1" aria-label="${dayName("2025-12-31")}: 0 of 1 goals met" aria-pressed="false"`,
    ),
  );
  assert.match(
    html,
    /<button(?![^>]*disabled="")[^>]*aria-label="Previous day"/,
  );
  assert.match(html, /<button(?=[^>]*disabled="")[^>]*aria-label="Next day"/);
  assert.match(html, /<span class="sr-only">Met<\/span><span[^>]*>Water/);
  assert.match(
    html,
    /aria-live="polite" aria-atomic="true"[^>]*>[^<]*1 of 1 met/,
  );

  await refreshToday(client, admin.user.id);
  assert.equal(client.getQueryState(query.queryKey)?.isInvalidated, true);

  // A failed refetch keeps the cached grid beside the alert.
  client.setQueryData(query.queryKey, [
    {
      day: "2026-01-01",
      goals: [{ goal: "water", label: "Water", met: false }],
    },
  ]);
  client
    .getQueryCache()
    .find({ queryKey: query.queryKey })
    ?.setState({ status: "error", error: new Error("Example failure") });
  const failed = render(false);
  assert.match(failed, /data-slot="goal-day".*role="alert"/s);
  assert.match(failed, /<li class="[^"]*text-ink-2">/);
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
    [true, true, true, true, false],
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
    [3, false],
    [4, true],
  ]);
  assert.deepEqual(
    ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "a"].map(
      (key) => stepDay(key, 10, 20),
    ),
    [9, 11, 3, 17, 0, 19, undefined],
  );
  assert.deepEqual(
    [stepDay("ArrowLeft", 3, 20), stepDay("ArrowRight", 17, 20)],
    [0, 19],
  );
});
