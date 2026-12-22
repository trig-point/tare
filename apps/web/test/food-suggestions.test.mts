import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { OutboxReplay } from "../src/outbox-replay.ts";
import { openOutboxStore, type QueueEntry } from "../src/outbox-store.ts";
import { type TodayData, todayKey } from "../src/today-api.ts";
import "fake-indexeddb/auto";
import { test } from "./support.mts";
import "./tsx.mts";

const { FoodSuggestions, suggestionLog } = await import(
  "../src/food-suggestions.tsx"
);

async function setup(context: TestContext, refuse = false) {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    refuse && path === "/api/intake"
      ? Response.json({ error: { code: "invalid_request" } }, { status: 400 })
      : admin.request(path, init),
  );
  const saved = await admin.request("/api/intake", {
    method: "POST",
    body: JSON.stringify({ client_id: "shake", name: "Shake", protein_g: 1 }),
  });
  const { entry } = await saved.json();
  let online = false;
  const store = await openOutboxStore({ name: `shake-${crypto.randomUUID()}` });
  await store.cacheSession(0, { user: admin.user, mode: "fallback" });
  const replay = new OutboxReplay({
    store,
    online: () => online,
    channel: null,
    events: null,
  });
  const client = new QueryClient();
  context.after(async () => {
    await replay.close();
    store.close();
    client.clear();
  });
  const food = {
    food_id: entry.food_id,
    name: "Example shake",
    kcal: 1,
    protein_g: 1,
  };
  client.setQueryData(todayKey(admin.user.id), {
    day: "2026-01-02",
    food_suggestions: [food],
  });
  const log = client
    .getMutationCache()
    .build(
      client,
      suggestionLog(client, replay, admin.user, "2026-01-02", food),
    );
  const done = log.execute(undefined);
  done.catch(() => undefined);
  return {
    done,
    foodId: food.food_id,
    send: () => {
      online = true;
      return replay.wake();
    },
    cached: () =>
      client.getQueryData<TodayData>(todayKey(admin.user.id))?.food_suggestions,
    render: (day: string, pending: object[] = []) =>
      renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(FoodSuggestions, {
            suggestions: [food],
            day,
            person: admin.user,
            replay,
            pending: pending as QueueEntry[],
          }),
        ),
      ),
  };
}

test("a tap hides the food for its day until sent, then leaves the day read", async (context) => {
  const { done, send, cached, render, foodId } = await setup(context);
  assert.equal(render("2026-01-02"), "");
  assert.match(
    render("2026-01-03"),
    /Low-appetite day.*1 g protein · 1 kcal.*Log Example shake/s,
  );
  assert.equal(render("2026-01-03", [{ body: { food_id: foodId } }]), "");
  await send();
  await done;
  assert.deepEqual(cached(), []);
});

test("a refused tap brings the food back as not saved", async (context) => {
  const { done, send, render } = await setup(context, true);
  await send();
  await assert.rejects(done);
  assert.match(render("2026-01-02"), /Not saved.*Log Example shake/);
});
