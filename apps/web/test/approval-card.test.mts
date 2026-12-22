import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as element } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { weekViewKey } from "../src/week-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { openingQuestion, QuestionDeck, keepForBack } = await import(
  "../src/questions.tsx"
);
const Router = await import("@tanstack/react-router");

const extras = { week_start: "2026-01-04", revision: 3 };
const lunch = {
  id: 1,
  day: "2026-01-06",
  purpose: "lunch",
  state: "approved",
  payer: "Work lunch",
  window: { start: "11:00", end: "14:00" },
  estimate_cents: 3000,
};
const plate = {
  position: 0,
  state: "planned",
  servings: null,
  reference: { name: "Example plate" },
};
const week = (orders: object[], revision = 3) => ({
  status: "open_week",
  week: { revision },
  order_intents: orders,
  day_plans: [
    { day: "2026-01-05", plan: { planned_items: [plate] } },
    { day: "2026-01-06", plan: { planned_items: [] } },
  ],
});

async function card(read: object) {
  // retryOnMount off keeps a seeded failure visible in a static render.
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, gcTime: Infinity },
    },
  });
  const queryKey = weekViewKey(1, extras.week_start);
  if (read instanceof Error)
    await client.prefetchQuery({
      queryKey,
      queryFn: () => Promise.reject(read),
    });
  else client.setQueryData(queryKey, read);
  const question = {
    id: 1,
    kind: "approve_week",
    subject_ref: "1",
    prompt: "Approve this week?",
    answer_schema: extras,
    created_at: "",
  };
  const deck = () =>
    element(QuestionDeck, {
      person: 1,
      questions: [question],
      online: true,
      start: 1,
      onClose: () => {},
    });
  const router = Router.createRouter({
    routeTree: Router.createRootRoute({ component: deck }),
    history: Router.createMemoryHistory(),
  });
  await router.load();
  return renderToStaticMarkup(
    element(
      QueryClientProvider,
      { client },
      element(Router.RouterProvider, { router }),
    ),
  );
}

test("the approval card lists a planned order", async () => {
  assert.match(
    await card(week([lunch])),
    /Tue, Jan 6: lunch, 11:00 to 14:00, about \$30\.00, Work lunch/,
  );
});

test("a week without orders says so", async () => {
  assert.match(await card(week([])), />No orders</);
});

test("the approval card lists meals by day and counts the empty days", async () => {
  assert.match(
    await card(week([])),
    />Mon, Jan 5: Example plate<\/li><li>1 day with no meals planned</,
  );
});

test("the approval card links to its week", async () => {
  assert.match(
    await card(week([])),
    /<a[^>]*href="\/week\?start=2026-01-04"[^>]*>See the week/,
  );
});

test("a failed week read keeps Approve", async () => {
  const html = await card(new Error("example failure"));
  assert.match(html, /Couldn’t load the week/);
  assert.match(html, /<button(?![^>]*disabled="")[^>]*>Approve</);
});

test("a week read at another revision is not shown", async () => {
  assert.doesNotMatch(await card(week([lunch], 2)), /Work lunch|No orders/);
});

test("Back from the week reopens the approval that was followed", async () => {
  const history = Router.createMemoryHistory({
    initialEntries: ["/questions"],
  });
  const routeTree = Router.createRootRoute();
  const router = Router.createRouter({ routeTree, history });
  await router.load();
  keepForBack(router, 2);
  await router.navigate({ to: "/week" });
  history.back();
  await router.load();
  const { question } = router.state.location.search as { question?: number };
  assert.equal(openingQuestion([{ id: 1 }, { id: 2 }], question), 2);
});
