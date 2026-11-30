import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Router from "@tanstack/react-router";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { createRoot } from "react-dom/client";
import { type DueDose, dueDosesKey } from "../src/doses-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { window, document } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
const { DueDoses, doseTapDelay } = await import("../src/due-doses.tsx");

const tablet: DueDose = {
  key: "tablet",
  name: "Example Tablet",
  scheduled_at: "2026-01-01T08:00:00Z",
  status: "due",
};
const drops = { ...tablet, key: "drops", name: "Example Drops" };

async function mount(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const scroll = context.mock.fn(function (this: HTMLElement) {});
  window.HTMLElement.prototype.scrollIntoView = scroll;
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(dueDosesKey(1), [tablet, drops]);
  const router = Router.createRouter({
    routeTree: Router.createRootRoute(),
    history: Router.createMemoryHistory({ initialEntries: ["/#doses"] }),
    isServer: false,
  });
  await router.load();
  const container = document.createElement("div");
  const root = createRoot(container);
  function show(visible: boolean) {
    const doses =
      visible &&
      createElement(DueDoses, { person: 1, online: true, timezone: "UTC" });
    const view = jsx(Router.RouterContextProvider, {
      router,
      children: doses,
    });
    return act(() =>
      root.render(createElement(QueryClientProvider, { client }, view)),
    );
  }
  context.after(async () => {
    await act(() => root.unmount());
    client.clear();
  });
  await show(true);
  const advance = () => act(() => context.mock.timers.tick(700));
  return { advance, client, container, router, scroll, show };
}

test("scrolls to doses once per arrival at /#doses", async (context) => {
  const { advance, client, container, router, scroll, show } =
    await mount(context);
  assert.equal(scroll.mock.callCount(), 1);
  assert.equal(scroll.mock.calls[0]?.this, container.querySelector("#doses"));
  await act(() => {
    client.setQueryData(dueDosesKey(1), [tablet]);
  });
  await advance();
  assert.equal(container.querySelectorAll("li").length, 1);
  assert.equal(scroll.mock.callCount(), 1);
  for (const path of ["/", "/#doses"]) {
    router.history.push(path);
    await router.load();
    await show(true);
  }
  assert.equal(scroll.mock.callCount(), 2);
});

test("Taken and Skip have distinct accessible names", async (context) => {
  const { container } = await mount(context);
  for (const { name } of [tablet, drops]) {
    assert.ok(container.querySelector(`button[aria-label="Taken: ${name}"]`));
    assert.ok(container.querySelector(`button[aria-label="Skip: ${name}"]`));
  }
});

test("a pending answer keeps both buttons disabled after a row remount", async (context) => {
  const { advance, client, container, show } = await mount(context);
  const buttons = () =>
    container.querySelectorAll<HTMLButtonElement>("li:first-child button");
  const disabled = () => Array.from(buttons(), (button) => button.disabled);
  await advance();
  assert.deepEqual(disabled(), [false, false]);
  const previous = buttons()[0];
  const response = Promise.withResolvers<void>();
  const mutation = client.getMutationCache().build(client, {
    mutationKey: ["dose-answer", 1, tablet.key],
    mutationFn: () => response.promise,
  });
  const answer = mutation.execute(undefined);
  try {
    await show(false);
    await show(true);
    await advance();
    assert.notEqual(buttons()[0], previous);
    assert.deepEqual(disabled(), [true, true]);
  } finally {
    response.resolve();
    await answer;
  }
});

test("unsubscribing cancels the pending dose tap timer", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const notify = context.mock.fn();
  doseTapDelay(drops.key).subscribe(notify);
  doseTapDelay(tablet.key).subscribe(notify)();
  context.mock.timers.tick(700);
  assert.equal(notify.mock.callCount(), 1);
});
