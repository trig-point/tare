import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  json,
  pantryHarness,
} from "../../../packages/engine/test/support/pantry-fake.ts";
import {
  buyBatch,
  setup,
} from "../../../packages/engine/test/support/prep-batch.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "../../../packages/engine/test/support/submit-week.ts";
import { dayKey } from "../src/days-api.ts";
import { dayName } from "../src/goals-api.ts";
import { planKey } from "../src/plan-api.ts";
import { prepActions, prepFailureText } from "../src/prep-api.ts";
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
  assert.ok(view.status === "open_week" && view.approval.question);
  assert.match(
    html,
    new RegExp(
      `<a[^>]*href="/questions\\?question=${view.approval.question.id}"[^>]*>Open approval question`,
    ),
  );
});

test("a past day with no plan says so, while today and later keep their slots", async (context) => {
  const { admin } = await passingWeek(context);
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  assert.equal(view.status, "open_week");
  if (view.status !== "open_week") return;
  const today = "2026-01-07";
  const midWeek = {
    ...view,
    today,
    day_plans: view.day_plans.map((entry) =>
      entry.day < today ? { ...entry, plan: null } : entry,
    ),
  };
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), midWeek],
  ]);
  assert.equal(html.match(/Past day/g)?.length, 3);
  assert.match(html.slice(html.indexOf(dayName(today))), /Breakfast/);
});

test("an ended week shows its stage", async (context) => {
  const { admin } = await passingWeek(context);
  context.mock.method(globalThis, "fetch", admin.request);
  const view = await readWeekView(undefined, signal);
  assert.equal(view.status, "open_week");
  if (view.status !== "open_week") return;
  const ended = { ...view, week: { ...view.week, closed: true } };
  const html = await render(admin.user.id, "/week", [
    [weekViewKey(admin.user.id, undefined), ended],
  ]);
  assert.match(html, /Week ended, draft/);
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

/** A prepared week where each write is recorded; the client holds the week page's cached read. */
async function prepWeek(context: TestContext, connected = false) {
  const harness = connected
    ? await pantryHarness(context, undefined, "fallback")
    : undefined;
  const { admin, batch, ...users } = await setup(context, "fallback", harness);
  // Rice is linked and the chicken is not.
  harness?.bind("food", users.rice, 7);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const sent: { path: string; body: { mutation_id: string } }[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    (path: string, init: RequestInit = {}) => {
      if (init.body) sent.push({ path, body: JSON.parse(String(init.body)) });
      return admin.request(path, init);
    },
  );
  const person = admin.user.id;
  const client = new QueryClient();
  const key = weekViewKey(person, undefined);
  const read = async () => {
    const view = await readWeekView(undefined, signal);
    assert.equal(view.status, "open_week");
    return view;
  };
  client.setQueryData(key, await read());
  return {
    sent,
    client,
    key,
    setNow: users.setNow,
    batchId: planned.body.batch.id as number,
    buy: () => buyBatch(admin, planned.body.batch.id),
    actions: prepActions(client, person),
    containers: async () => (await read()).batches[0]?.containers ?? [],
    firstBatch: async () => (await read()).batches[0],
    place: () =>
      json(admin, "/api/plan/slot", {
        food_id: planned.body.batch.food_id,
        position: 0,
        day: "2026-01-04",
        week_revision: users.revision(),
      }),
    person,
    admin,
    page: async (path = "/week") => {
      const weeks = await readOpenWeeks(signal);
      const views = await Promise.all(
        weeks.map(async ({ start_day }) => [
          weekViewKey(person, start_day),
          await readWeekView(start_day, signal),
        ]),
      );
      return render(person, path, [
        [key, await read()],
        [openWeeksKey(person), weeks],
        ...(views as [readonly unknown[], unknown][]),
      ]);
    },
  };
}

test("a batch shows its inputs as a cooking list in household measures", async (context) => {
  const { page } = await prepWeek(context);
  const html = await page();
  assert.match(html, /900 g Example chicken/);
  assert.match(html, /1 1\/4 cup dry Example rice/);
});

test("the Week page offers grocery confirmation, then cooking and undo", async (context) => {
  const { actions, batchId, firstBatch, page, sent, containers, place } =
    await prepWeek(context);
  assert.equal((await place()).status, 201);
  const planned = await page();
  assert.match(planned, />Got the groceries</);
  assert.doesNotMatch(planned, />(Mark prepped|Undo)</);
  await actions.markBought(batchId);
  const bought = await page();
  assert.doesNotMatch(bought, />Got the groceries</);
  assert.match(bought, />Mark prepped</);
  assert.match(bought, />Undo</);
  assert.match(bought, />Not cooked yet</);
  const purchase = (await firstBatch())?.bought;
  assert.ok(purchase);
  for (const container of await containers()) await actions.discard(container);
  const empty = await page();
  assert.match(empty, />Undo</);
  assert.doesNotMatch(empty, />Mark prepped</);
  await actions.undoBought(purchase.id);
  assert.doesNotMatch(await page(), />(Got the groceries|Mark prepped|Undo)</);
  assert.deepEqual(
    [sent.at(0)?.path, sent.at(-1)?.path],
    ["/api/plan/batch/bought", "/api/plan/batch/bought/undo"],
  );
});

test("Mark prepped sends a fresh mutation id, fills the fridge and refreshes the week", async (context) => {
  const { sent, client, key, person, batchId, actions, page, buy } =
    await prepWeek(context);
  await buy();
  assert.match(await page(), /Mark prepped/);
  const rereads = [planKey(person), dayKey(person, "2026-01-04")];
  for (const reread of rereads) client.setQueryData(reread, {});
  // Without a pantry connected there is nothing to tell the person.
  assert.deepEqual(await actions.markPrepped(batchId), []);
  for (const reread of [key, ...rereads])
    assert.equal(client.getQueryState(reread)?.isInvalidated, true);
  assert.equal(sent[0]?.path, "/api/plan/batch/prepped");
  assert.match(sent[0]?.body.mutation_id ?? "", /^[0-9a-f-]{36}$/);
  const html = await page();
  assert.doesNotMatch(html, /Mark prepped/);
  assert.equal(html.match(/Fridge, spoil by/g)?.length, 4);
  await assert.rejects(
    actions.markPrepped(batchId),
    (error) => prepFailureText(error) === "Already prepped",
  );
  assert.notEqual(sent[1]?.body.mutation_id, sent[0]?.body.mutation_id);
});

test("Move, Freeze and Discard call their operations and the week follows", async (context) => {
  const { sent, batchId, actions, containers, page, buy } =
    await prepWeek(context);
  await buy();
  await actions.markPrepped(batchId);
  const [first, second, third] = await containers();
  assert.ok(first && second && third);
  await actions.freeze(first);
  await actions.discard(second);
  // The page passes its whole slot choice, label included.
  const slot = { day: "2026-01-06", position: 0, label: "Tue, Jan 6 Lunch" };
  await actions.move(third, slot);
  assert.deepEqual(Object.keys(sent[3]?.body ?? {}).sort(), [
    "container_id",
    "day",
    "mutation_id",
    "position",
    "revision",
  ]);
  assert.deepEqual(
    sent.map((write) => write.path),
    [
      "/api/plan/batch/prepped",
      "/api/prep/containers/freeze",
      "/api/prep/containers/discard",
      "/api/prep/containers/move",
    ],
  );
  assert.deepEqual(
    (await containers()).map((container) => container.state),
    ["frozen", "discarded", "fridge", "fridge"],
  );
  const html = await page();
  // The Prep section also holds the recipe name, so read only Tuesday's own section.
  const tuesday = html
    .split("<section")
    .find((part) => part.includes(`<h2 class="m-0">${dayName("2026-01-06")}<`));
  assert.match(tuesday ?? "", /Example chicken and rice/);
  await assert.rejects(
    actions.freeze(first),
    (error) => prepFailureText(error) === "Changed elsewhere, try again",
  );
});

test("only fridge containers show a spoil-by date and actions", async (context) => {
  const { batchId, actions, containers, page, buy } = await prepWeek(context);
  const planned = await page();
  assert.doesNotMatch(planned, /spoil by|>(Move|Freeze|Discard)</);
  await buy();
  await actions.markPrepped(batchId);
  const [first, second] = await containers();
  assert.ok(first && second);
  await actions.freeze(first);
  await actions.discard(second);
  const html = await page();
  assert.equal(html.match(/spoil by/g)?.length, 2);
  for (const label of ["Move", "Freeze", "Discard"])
    assert.equal(html.match(new RegExp(`>${label}<`, "g"))?.length, 2, label);
});

test("Mark prepped names the pantry inputs it could not take", async (context) => {
  const { batchId, actions, buy } = await prepWeek(context, true);
  await buy();
  assert.deepEqual(await actions.markPrepped(batchId), [
    { position: 0, text: "Example chicken, no pantry product linked" },
  ]);
});

test("Move offers the open weeks' slots the engine accepts, keyed by day and position", async (context) => {
  const { admin, setNow, batchId, actions, containers, page, buy } =
    await prepWeek(context);
  setNow("2026-01-05T12:00:00.000Z");
  await json(admin, "/api/plan/settings", { keep_days: 7 });
  await buy();
  await actions.markPrepped(batchId);
  const [first, second] = await containers();
  assert.ok(first && second);
  assert.equal(first.spoil_by, "2026-01-12");
  assert.equal((await json(admin, "/api/plan/weeks", {})).status, 201);
  const html = await page("/week?start=2026-01-04");
  const offered = [...html.matchAll(/<option value="(\d{4}-[^"]+)">/g)];
  const expected = ["05", "06", "07", "08", "09", "10", "11", "12"]
    .flatMap((day) => [0, 1].map((position) => `2026-01-${day}:${position}`))
    // Lunch on Jan 5 ended at noon.
    .slice(1);
  // Each of the four fridge containers is offered today through its spoil-by day across both weeks.
  assert.deepEqual(
    offered.slice(0, 15).map((match) => match[1]),
    expected,
  );
  assert.equal(offered.length, 60);
  await actions.move(first, { day: "2026-01-12", position: 0 });
  await assert.rejects(
    actions.move(second, { day: "2026-01-13", position: 0 }),
    (error) => prepFailureText(error) === "It spoils before then",
  );
});

test("Move offers a placed container only slots after its own", async (context) => {
  const { admin, setNow, batchId, actions, containers, page, buy } =
    await prepWeek(context);
  setNow("2026-01-05T12:00:00.000Z");
  await json(admin, "/api/plan/settings", { keep_days: 7 });
  await buy();
  await actions.markPrepped(batchId);
  const [first] = await containers();
  assert.ok(first);
  await actions.move(first, { day: "2026-01-08", position: 1 });
  const html = await page("/week?start=2026-01-04");
  const [, afterLabel = ""] = html.split('aria-label="Move container 1 to"');
  const options = [
    ...(afterLabel.split("</select>")[0] ?? "").matchAll(
      /value="(\d{4}-[^"]+)"/g,
    ),
  ];
  assert.deepEqual(
    options.map((match) => match[1]),
    ["2026-01-09:0", "2026-01-09:1", "2026-01-10:0", "2026-01-10:1"],
  );
});

test("To buy groups servings and distinct days by food and purchase state", async () => {
  const { groupFoodPurchases } = await import("../src/week-api.ts");
  const first = {
    food_id: 1,
    name: "Example cup",
    day: "2026-01-05",
    servings: 1,
    purchase: "to_buy",
  } as const;
  const second = { ...first, food_id: 2, name: "Example bar" };
  const groups = groupFoodPurchases([
    first,
    { ...first, servings: 0.5 },
    { ...first, day: "2026-01-06", servings: 2 },
    { ...first, purchase: "bought" },
    second,
  ]);
  assert.deepEqual(groups, [
    {
      food_id: 1,
      name: first.name,
      to_buy: { servings: 3.5, days: ["2026-01-05", "2026-01-06"] },
      bought: { servings: 1, days: ["2026-01-05"] },
    },
    {
      food_id: 2,
      name: second.name,
      to_buy: { servings: 1, days: ["2026-01-05"] },
      bought: { servings: 0, days: [] },
    },
  ]);
  assert.deepEqual(groupFoodPurchases([]), []);
});
