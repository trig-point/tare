import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  assertionHeader,
  signAccessToken,
} from "../../../packages/engine/test/auth-support.ts";
import {
  call,
  day,
  withIntents,
  workPayer,
} from "../../../packages/engine/test/support/plan-orders.ts";
import {
  type Clock,
  dayMove,
  moveDay,
  moveFailureText,
  payersKey,
  readPayers,
} from "../src/day-delivery-api.ts";
import { dayName } from "../src/goals-api.ts";
import { accountKey, readAccount } from "../src/settings-api.ts";
import {
  openWeeksKey,
  readOpenWeeks,
  readWeekView,
  weekViewKey,
} from "../src/week-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { Week } = await import("../src/week.tsx");
const { MovePlan, MoveSummary } = await import("../src/day-delivery.tsx");
const { QuestionDeck } = await import("../src/questions.tsx");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const signal = new AbortController().signal;
const home = {
  ...workPayer,
  name: "Home card",
  daily_cents: null,
  delivery: "home",
};

/** Monday holds a lunch and groceries on the work payer in an approved week. */
async function approvedWeek(context: TestContext, extra = [home]) {
  const users = await withIntents(context);
  const { admin, database } = users;
  // The page reads its own clock, so it must agree with the engine's.
  context.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-01-01T00:00:10.000Z"),
  });
  await call(admin, "POST", "/api/plan/settings", {
    payers: [workPayer, ...extra],
  });
  // The shared sign-in lapses a minute in, and some cases run days later.
  const assertion = assertionHeader(
    await signAccessToken({ email: "admin@example.com", exp: 4_000_000_000 }),
  );
  context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit = {}) =>
      users.app.request(path, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          ...assertion,
        },
      }),
  );
  const read = async () => {
    const view = await readWeekView(undefined, signal);
    assert.equal(view.status, "open_week");
    return view;
  };
  await call(admin, "POST", "/api/plan/orders", {
    day,
    revision: (await read()).week.revision,
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 400, freshness: "staple" },
    ],
  });
  database.exec(
    "UPDATE plan_weeks SET state = 'approved'; UPDATE plan_order_intents SET state = 'approved'",
  );
  const client = new QueryClient();
  const person = admin.user.id;
  const move = async (delivery: "home" | "work") =>
    moveDay(client, person, {
      day,
      revision: (await read()).week.revision,
      delivery,
    });
  return { ...users, client, person, read, move };
}

async function render<Props extends object>(
  seeds: [readonly unknown[], unknown][],
  component: FunctionComponent<Props>,
  props: Props,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  for (const [key, data] of seeds) client.setQueryData(key, data);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => createElement(component, props),
    }),
    history: createMemoryHistory(),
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

/** Which day-move buttons the Week page draws. */
async function controls(person: number) {
  const html = await render(
    [
      [weekViewKey(person, undefined), await readWeekView(undefined, signal)],
      [payersKey(person), await readPayers(signal)],
      [accountKey(person), await readAccount(signal)],
    ],
    Week,
    { person, online: true },
  );
  return html.match(/I’m (home|at the office)(?=<)/g) ?? [];
}

test("the day control shows only while it can move something", async (context) => {
  const { database, person } = await approvedWeek(context);
  // Monday, then another day holding groceries.
  assert.deepEqual(await controls(person), ["I’m home", "I’m home"]);
  database.exec("UPDATE plan_order_intents SET state = 'placing'");
  assert.deepEqual(await controls(person), []);
  // Placed orders stay where they are, so nothing is left to move.
  database.exec("UPDATE plan_order_intents SET state = 'placed'");
  assert.deepEqual(await controls(person), []);
  // With no order at all, the planned work lunch can still move.
  database.exec(
    "UPDATE plan_order_intents SET state = 'cancelled', cancelled_at = '2026-01-01T00:00:10.000Z'",
  );
  assert.deepEqual(await controls(person), ["I’m home"]);
  database.exec("UPDATE plan_weeks SET state = 'draft'");
  assert.deepEqual(await controls(person), []);
});

test("a move lists what moved and what stayed, and the change back works", async (context) => {
  const { database, person, move } = await approvedWeek(context);
  database.exec(
    "UPDATE plan_order_intents SET state = 'placed' WHERE purpose = 'groceries'",
  );
  const summary = renderToStaticMarkup(
    createElement(MoveSummary, { result: await move("home") }),
  );
  assert.match(summary, /Moved: Lunch \(Home card\)/);
  assert.match(summary, /Already placed: Groceries \(Work\)/);
  assert.deepEqual(await controls(person), ["I’m at the office"]);
  const back = await move("work");
  assert.deepEqual(
    back.moved.map(({ payer }) => payer),
    ["Work"],
  );
  assert.deepEqual(await controls(person), ["I’m home"]);
});

// The engine's own cases: what stands on the day, when, and what moves.
const open = "2026-01-05T11:00:00.000Z";
const ended = "2026-01-05T11:30:00.000Z";
const groceriesLine = "Groceries order, 10:00 to 11:30: Home card";
const lunchLine = "Lunch, not ordered yet, 10:00 to 11:30: Home card";
for (const [name, lunch, groceries, now, lines] of [
  ["only the plan", "cancelled", "cancelled", open, [lunchLine]],
  ["only the plan, ended", "cancelled", "cancelled", ended, []],
  [
    "groceries and lunch",
    "cancelled",
    "approved",
    open,
    [groceriesLine, lunchLine],
  ],
  ["groceries, lunch ended", "cancelled", "approved", ended, []],
  [
    "later groceries, lunch ended",
    "cancelled",
    "approved",
    ended,
    ["Groceries order, 14:00 to 16:00: Home card"],
  ],
  ["lunch placed", "placed", "approved", open, [groceriesLine]],
] as const)
  test(`the confirm step matches the engine: ${name}`, async (context) => {
    const users = await approvedWeek(context);
    const { database, read, move, setNow } = users;
    const set = database.prepare(
      "UPDATE plan_order_intents SET state = @state, cancelled_at = iif(@state = 'cancelled', '2026-01-01T00:00:10.000Z', NULL) WHERE day = @day AND purpose = @purpose",
    );
    set.run({ state: lunch, day, purpose: "lunch" });
    set.run({ state: groceries, day, purpose: "groceries" });
    if (name.startsWith("later"))
      database.exec(
        "UPDATE plan_order_intents SET start_minute = 840, end_minute = 960 WHERE purpose = 'groceries'",
      );
    setNow(now);
    const view = await read();
    const entry = view.week.days.find((one) => one.day === day);
    assert.ok(entry);
    const clock: Clock = { ...(await readAccount(signal)), now: new Date(now) };
    const planned = dayMove(view, entry, await readPayers(signal), clock);
    const html = planned
      ? renderToStaticMarkup(
          createElement(MovePlan, {
            move: planned,
            chosen: "",
            onChoose: () => {},
          }),
        )
      : "";
    const shown = [...html.matchAll(/<li>([^<]*)<\/li>/g)].map(
      ([, line]) => line,
    );
    // A grocery order whose window has ended is offered; the engine refuses it.
    if (name === "groceries, lunch ended") {
      assert.deepEqual(shown, [groceriesLine]);
      await assert.rejects(
        move("home"),
        (error) => moveFailureText(error) === "The order time has passed",
      );
      return;
    }
    assert.deepEqual(shown, lines);
    if (!planned) {
      await assert.rejects(move("home"));
      return;
    }
    const result = await move("home");
    assert.equal(
      result.moved.length + Number(shown.includes(lunchLine)),
      lines.length,
    );
    assert.equal(
      renderToStaticMarkup(createElement(MoveSummary, { result })).includes(
        "Lunch, not ordered yet: Home card",
      ),
      shown.includes(lunchLine),
    );
  });

test("a refused move shows its sentence and rereads the week", async (context) => {
  const { client, person, move } = await approvedWeek(context, []);
  client.setQueryData(weekViewKey(person, undefined), {});
  await assert.rejects(
    move("home"),
    (error) => moveFailureText(error) === "Ask your agent to add a payer",
  );
  assert.equal(
    client.getQueryState(weekViewKey(person, undefined))?.isInvalidated,
    true,
  );
  await assert.rejects(
    moveDay(client, person, { day, revision: 1, delivery: "home" }),
    (error) => moveFailureText(error) === "Changed elsewhere, try again",
  );
});

test("an order question names its payer and links to its day", async (context) => {
  const { person, lunchId, read } = await approvedWeek(context);
  const view = await read();
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/engine/test/fixtures/order-questions/confirm_order.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const question = {
    ...fixture,
    id: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    answer_schema: {
      ...fixture.answer_schema,
      intent_id: lunchId,
      delivery: "home",
    },
  };
  const weeks = await readOpenWeeks(signal);
  const html = await render(
    [
      [openWeeksKey(person), weeks],
      [weekViewKey(person, view.week.start_day), view],
    ],
    QuestionDeck,
    {
      person,
      questions: [question],
      online: true,
      start: 1,
      onClose: () => {},
    },
  );
  assert.match(html, /Paid by Work/);
  assert.match(html, /Select the home address in DoorDash/);
  assert.ok(
    html.includes(`href="/week?start=${view.week.start_day}#${day}"`),
    html,
  );
  assert.ok(html.includes(`See ${dayName(day)}`));
});
