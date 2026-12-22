import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { enqueueFood } from "../src/food-api.ts";
import { OutboxReplay } from "../src/outbox-replay.ts";
import {
  type OutboxStore,
  openOutboxStore,
  type QueueEntry,
} from "../src/outbox-store.ts";
import { todayKey } from "../src/today-api.ts";
import "fake-indexeddb/auto";
import { test } from "./support.mts";
import "./tsx.mts";

const { FoodSuggestions, watchTap } = await import(
  "../src/food-suggestions.tsx"
);

const food = {
  food_id: 7,
  source_food_id: null as number | null,
  client_id: "suggested-food:2026-01-02:7",
  name: "Example shake",
  kcal: 1,
  protein_g: 1,
};

async function setup(context: TestContext) {
  // The queue stamps entries with the real time, so Today must read the same day.
  const { admin } = await twoUsers(context, "fallback", {
    clock: { now: () => new Date() },
  });
  let refuse = false;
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
  const suggestion = {
    ...food,
    food_id: entry.food_id as number,
    client_id: `suggested-food:2026-01-02:${entry.food_id}`,
  };
  let online = false;
  const name = `shake-${crypto.randomUUID()}`;
  const stores: OutboxStore[] = [];
  const open = async () => {
    const store = await openOutboxStore({ name });
    stores.push(store);
    return store;
  };
  const store = await open();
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
    for (const opened of stores) opened.close();
    client.clear();
  });
  let reads = 0;
  const read = async () => {
    reads++;
    return (await admin.request("/api/today")).json();
  };
  return {
    admin,
    store,
    open,
    replay,
    client,
    suggestion,
    read,
    reads: () => reads,
    tap: () =>
      enqueueFood(
        replay,
        admin.user,
        {
          reference: { kind: "food", id: suggestion.food_id },
          name: suggestion.name,
          brand: null,
          serving: null,
          kcal: 1,
          protein_g: 1,
        },
        "1",
        undefined,
        suggestion.client_id,
      ),
    send: (refused = false) => {
      refuse = refused;
      online = true;
      return replay.wake();
    },
    logged: async () =>
      (await read()).entries.filter(
        (row: { client_id: string }) => row.client_id !== "shake",
      ),
    /** Watches the tap as a mounted row does; resolves when the row may return. */
    async watch() {
      const queryKey = todayKey(admin.user.id);
      await client.prefetchQuery({ queryKey, queryFn: read });
      const observer = new QueryObserver(client, {
        queryKey,
        queryFn: read,
        staleTime: Number.POSITIVE_INFINITY,
      });
      context.after(observer.subscribe(() => undefined));
      const ended = Promise.withResolvers<void>();
      context.after(
        watchTap(client, replay, admin.user.id, suggestion.client_id, () =>
          ended.resolve(),
        ),
      );
      return ended.promise;
    },
  };
}

const person = { id: 1, username: "example-person" };
const render = (records: object[], suggestion = food) =>
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(FoodSuggestions, {
        suggestions: [suggestion],
        person,
        replay: {} as OutboxReplay,
        records: records as QueueEntry[],
      }),
    ),
  );
const queued = (body: object, extra: object = {}) => ({
  kind: "intake",
  state: "pending",
  client_id: "other",
  body,
  ...extra,
});

test("a queued entry for the food, its source or the key hides the row", () => {
  assert.match(
    render([]),
    /Low-appetite day.*1 g protein · 1 kcal.*Log Example shake/s,
  );
  const sourced = { ...food, source_food_id: 3 };
  assert.equal(render([queued({ source_food_id: 3 })], sourced), "");
  assert.equal(render([queued({ food_id: 7 })]), "");
  assert.equal(render([queued({}, { client_id: food.client_id })]), "");
  assert.match(render([queued({ source_food_id: null })]), /Log Example/);
  assert.match(render([queued({ food_id: 7 }, { kind: "weight" })]), /Log/);
});

test("only a refusal under the key shows Not saved", () => {
  const refused = { state: "rejected", client_id: food.client_id };
  assert.match(
    render([queued({}, { ...refused, error_code: "invalid_request" })]),
    /Not saved.*Log Example shake/,
  );
  const saved = render([
    queued({}, { ...refused, error_code: "already_saved" }),
  ]);
  assert.match(saved, /Log Example shake/);
  assert.doesNotMatch(saved, /Not saved/);
});

test("two sends of one suggestion leave one entry", async (context) => {
  const { tap, send, logged } = await setup(context);
  await tap();
  await send();
  await tap();
  await send();
  assert.equal((await logged()).length, 1);
});

test("a queued tap stays hidden after a reload", async (context) => {
  const { tap, open, admin, suggestion } = await setup(context);
  await tap();
  const reopened = await open();
  assert.equal(render(await reopened.entries(admin.user.id), suggestion), "");
});

test("a discarded refusal brings the row back", async (context) => {
  const { tap, send, watch, store, suggestion } = await setup(context);
  await tap();
  const ended = watch();
  await send(true);
  await ended;
  const [refused] = await store.entries();
  assert.ok(refused);
  assert.match(render([refused], suggestion), /Not saved/);
  await store.discard(refused);
  assert.match(render(await store.entries(), suggestion), /Log Example/);
});

test("an entry deleted before the refresh brings the row back", async (context) => {
  const { tap, send, watch, store, admin, logged, suggestion, reads } =
    await setup(context);
  await tap();
  await send();
  const [entry] = await logged();
  await admin.request(`/api/intake/${entry.id}`, { method: "DELETE" });
  const before = reads();
  await watch();
  // The row returns only on the second read: the one made after the send.
  assert.equal(reads() - before, 2);
  assert.match(render(await store.entries(), suggestion), /Log Example/);
});
