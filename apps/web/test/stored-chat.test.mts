import assert from "node:assert/strict";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type CardRow, canConfirm } from "../src/food-chat-api.ts";
import { editCardDish, sentDish } from "../src/food-chat-dish.ts";
import type { OutboxReplay } from "../src/outbox-replay.ts";
import { chatPollMs, StoredChatClient } from "../src/stored-chat-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { StoredChat, manualFormKey, sendStoredMessage, restoreMessage } =
  await import("../src/stored-chat.tsx");

class MemoryStorage {
  values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  clear() {
    this.values.clear();
  }
}

test("a lost send is retried with the same ID and a reply appears on return", async (context) => {
  const storage = new MemoryStorage();
  const sent: { client_message_id: string }[] = [];
  let lose = true;
  const fetcher: typeof fetch = async (path, options) => {
    if (String(path).endsWith("/turn")) {
      sent.push(JSON.parse(String(options?.body)));
      if (lose) {
        lose = false;
        throw new Error("Disconnected");
      }
      return Response.json(
        { id: 1, state: "running", result: null },
        { status: 202 },
      );
    }
    return Response.json({
      chat_id: 1,
      history_from: 0,
      messages: [
        { id: 1, role: "user", content: "Example" },
        { id: 2, role: "assistant", content: "Example reply" },
      ],
      turn: null,
      card_revision: 0,
      card: null,
    });
  };
  const first = new StoredChatClient(1, storage, fetcher);
  let draft = "Example";
  await assert.rejects(
    first.send(1, draft, () => {
      draft = "";
    }),
  );
  assert.equal(draft, "");
  assert.equal(first.pending()[0]?.text, "Example");
  const returning = new StoredChatClient(1, storage, fetcher);
  await returning.retry(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.client_message_id, sent[1]?.client_message_id);
  assert.equal(
    (await returning.read()).messages.at(-1)?.content,
    "Example reply",
  );
  assert.equal(storage.length, 1);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const routeTree = createRootRoute({
    component: () =>
      createElement(StoredChat, {
        person: { id: 1, username: "example" },
        online: false,
        records: [],
        replay: {} as OutboxReplay,
      }),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const markup = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(RouterProvider, { router }),
    ),
  );
  assert.match(markup, /Example reply/);
});

test("an accepted send survives a failed read and the reply appears later", async () => {
  const storage = new MemoryStorage();
  let reads = 0;
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: null,
    card_revision: 0,
    card: null,
  };
  const client = new StoredChatClient(1, storage, async (path) => {
    if (String(path).endsWith("/turn"))
      return Response.json(
        { id: 7, state: "running", result: null },
        { status: 202 },
      );
    reads++;
    if (reads === 1) throw new Error("Disconnected");
    return Response.json({
      ...snapshot,
      messages: [
        { id: 7, role: "user", content: "Example" },
        { id: 8, role: "assistant", content: "Reply" },
      ],
      turn: {
        id: 7,
        state: "finished",
        result: { status: "ok", reply: "Reply", limit: null, rows: [] },
      },
    });
  });
  client.remember(snapshot);
  await client.send(1, "Example");
  assert.equal(client.cached()?.turn?.id, 7);
  assert.equal(client.hasPending(), true);
  await assert.rejects(client.read());
  assert.equal(client.cached()?.turn?.id, 7);
  assert.equal((await client.read()).messages.at(-1)?.content, "Reply");
  assert.equal(client.hasPending(), false);
});

test("storage errors do not stop sending and unreadable entries do not lock chat", async () => {
  const broken = {
    get length(): number {
      throw new Error("Blocked");
    },
    key() {
      throw new Error("Blocked");
    },
    getItem() {
      throw new Error("Blocked");
    },
    setItem() {
      throw new Error("Blocked");
    },
    removeItem() {
      throw new Error("Blocked");
    },
  };
  const client = new StoredChatClient(1, broken, async () =>
    Response.json({ id: 1, state: "running", result: null }, { status: 202 }),
  );
  await client.send(1, "Example");
  const storage = new MemoryStorage();
  storage.setItem("tare:chat-turn:1:broken", "{");
  assert.equal(new StoredChatClient(1, storage).hasPending(), false);
});

test("a refused or replaced message keeps its text and releases the chat", async () => {
  for (const replaced of [false, true]) {
    const storage = new MemoryStorage();
    const fetcher: typeof fetch = async () =>
      Response.json({ error: { code: "chat_changed" } }, { status: 409 });
    const client = new StoredChatClient(1, storage, fetcher);
    let saved = false;
    if (replaced) {
      const disconnected = new StoredChatClient(1, storage, async () => {
        throw new Error("Disconnected");
      });
      await assert.rejects(disconnected.send(1, "Keep this"));
    }
    await assert.rejects(
      replaced
        ? client.retry(2)
        : client.send(1, "Keep this", () => {
            saved = true;
          }),
      (error: unknown) =>
        error instanceof Error && "text" in error && error.text === "Keep this",
    );
    assert.equal(client.hasPending(), false);
    if (!replaced) assert.equal(saved, true);
  }
  for (const [status, code] of [
    [409, "turn_active"],
    [503, "unavailable"],
    [408, "timeout"],
    [429, "rate_limited"],
  ] as const) {
    const client = new StoredChatClient(1, new MemoryStorage(), async () =>
      Response.json({ error: { code } }, { status }),
    );
    await assert.rejects(client.send(1, "Retry this"));
    assert.equal(client.hasPending(), true);
    assert.equal(client.pending()[0]?.text, "Retry this");
  }
});

test("a refusal remains for the next visit and keeps newer text", async () => {
  const storage = new MemoryStorage();
  const first = new StoredChatClient(1, storage, async () =>
    Response.json({ error: { code: "chat_changed" } }, { status: 409 }),
  );
  await assert.rejects(first.send(1, "Earlier"));
  const returning = new StoredChatClient(1, storage);
  const refusal = returning.refusals()[0];
  assert.ok(refusal);
  assert.equal(restoreMessage(refusal.text, "Newer"), "Earlier\nNewer");
  returning.acknowledgeRefusal(refusal.key);
  assert.deepEqual(returning.refusals(), []);
});

test("a rate limit waits for the next poll before retrying", async (context) => {
  let now = 1_000;
  context.mock.method(Date, "now", () => now);
  let requests = 0;
  const client = new StoredChatClient(1, new MemoryStorage(), async () => {
    requests++;
    return requests === 1
      ? Response.json({ error: { code: "busy" } }, { status: 429 })
      : Response.json({ id: 1, state: "running", result: null });
  });
  await assert.rejects(client.send(1, "Example"));
  await client.retry(1);
  assert.equal(requests, 1);
  now += chatPollMs;
  await client.retry(1);
  assert.equal(requests, 2);
});

test("a failed retry leaves the stored reply readable", async () => {
  for (const code of [
    "turn_active",
    "no_agent_configured",
    "agent_key_required",
  ]) {
    const storage = new MemoryStorage();
    const first = new StoredChatClient(1, storage, async () => {
      throw new Error("Disconnected");
    });
    await assert.rejects(first.send(1, "Keep this"));
    const client = new StoredChatClient(1, storage, async (path) =>
      String(path).endsWith("/turn")
        ? Response.json(
            { error: { code } },
            { status: code === "turn_active" ? 409 : 503 },
          )
        : Response.json({
            chat_id: 1,
            history_from: 0,
            messages: [{ id: 1, role: "assistant", content: "Saved reply" }],
            turn: null,
            card_revision: 0,
            card: null,
          }),
    );
    const result = await client.readAndRetry(async () => true);
    assert.equal(result.snapshot.messages[0]?.content, "Saved reply");
    assert.equal(client.hasPending(), code === "turn_active");
    assert.equal(
      result.refused,
      code === "turn_active" ? undefined : "Keep this",
    );
  }
});

test("a timed-out send keeps its id and edits and stop have deadlines", async (context) => {
  const deadline = new AbortController();
  context.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const signals: (AbortSignal | null | undefined)[] = [];
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: null,
    card_revision: 0,
    card: null,
  };
  const client = new StoredChatClient(
    1,
    new MemoryStorage(),
    async (path, options) => {
      signals.push(options?.signal);
      if (String(path).endsWith("/turn"))
        return new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(options.signal?.reason),
            { once: true },
          );
        });
      return String(path).endsWith("/stop")
        ? new Response(null, { status: 204 })
        : Response.json(snapshot);
    },
  );
  const sent = client.send(1, "Example");
  const id = client.pending()[0]?.client_message_id;
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  await assert.rejects(sent);
  assert.equal(client.pending()[0]?.client_message_id, id);
  await client.edit({});
  await client.stop(1, 1);
  assert.deepEqual(signals, [
    deadline.signal,
    deadline.signal,
    deadline.signal,
  ]);
});

test("the chat read observes its deadline and the query cancellation signal", async (context) => {
  const deadline = new AbortController();
  const query = new AbortController();
  let duration = 0;
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    duration = milliseconds;
    return deadline.signal;
  });
  const client = new StoredChatClient(
    1,
    new MemoryStorage(),
    async (_path, options) =>
      new Promise<Response>((_resolve, reject) =>
        options?.signal?.addEventListener(
          "abort",
          () => reject(options.signal?.reason),
          { once: true },
        ),
      ),
  );
  const reading = client.read(query.signal);
  assert.equal(duration, 15_000);
  query.abort(new Error("Query cancelled"));
  await assert.rejects(reading, /Query cancelled/);
});

test("renaming a dish or place does not copy the old saved range", () => {
  const original = {
    place: "Example place",
    dish: "Example dish",
    low: "",
    high: "",
    ate: "1",
    of: "1",
    typed: false,
    read: { published: null, saved: { low: 100, high: 200 }, overwrite: null },
  };
  for (const patch of [{ dish: "Other dish" }, { place: "Other place" }]) {
    const renamed = editCardDish(original, patch);
    const changed = editCardDish(renamed, { low: "120" });
    assert.equal(changed.high, "");
  }
});

test("two rows for the same dish at one place cannot be confirmed", () => {
  const row: CardRow = {
    id: crypto.randomUUID(),
    words: "Example dish",
    reference: null,
    servings: "",
    food: null,
    onHand: null,
    dish: {
      place: "Example place",
      dish: "Example dish",
      low: "100",
      high: "200",
      ate: "1",
      of: "1",
      typed: true,
      read: { published: null, saved: null, overwrite: null },
    },
  };
  const state = {
    entries: [],
    draft: "",
    rows: [row],
    turn: false,
    confirming: false,
  };
  assert.ok(row.dish);
  assert.equal(canConfirm(state), true);
  assert.equal(
    canConfirm({ ...state, rows: [row, { ...row, id: crypto.randomUUID() }] }),
    false,
  );
  assert.equal(
    canConfirm({
      ...state,
      rows: [
        row,
        {
          ...row,
          id: crypto.randomUUID(),
          dish: { ...row.dish, place: "EXAMPLE PLACE", dish: "EXAMPLE DISH" },
        },
      ],
    }),
    false,
  );
  assert.equal(manualFormKey(row), row.id);
});

test("a pending manual entry holds both send and retry", async () => {
  const storage = new MemoryStorage();
  const calls: string[] = [];
  const id = crypto.randomUUID();
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: null,
    card_revision: 0,
    card: {
      local_day: "2026-01-01",
      dish_key: crypto.randomUUID(),
      read_only: false,
      rows: [
        {
          id,
          logged: false,
          words: "Example",
          reference: null,
          servings: 1,
          food: null,
          on_hand: null,
        },
      ],
    },
  };
  const client = new StoredChatClient(1, storage, async (path) => {
    calls.push(String(path));
    if (String(path).endsWith("/turn")) throw new Error("Disconnected");
    return Response.json(snapshot);
  });
  const replay = {
    flushCardConfirm: async (_person: number, _chat: number, ids: string[]) => {
      assert.deepEqual(ids, [id]);
      return false;
    },
  } as unknown as OutboxReplay;
  await assert.rejects(
    sendStoredMessage(
      client,
      replay,
      1,
      snapshot,
      "Keep text",
      () => assert.fail(),
      () => {},
    ),
  );
  assert.deepEqual(calls, []);
  await assert.rejects(client.send(1, "Keep text"));
  calls.length = 0;
  await client.readAndRetry((current) =>
    replay.flushCardConfirm(
      1,
      current.chat_id,
      current.card?.rows.map((row) => row.id),
    ),
  );
  assert.deepEqual(calls, ["/api/agent/chat"]);
  assert.equal(client.pending()[0]?.text, "Keep text");
});

test("dish guesses and edits keep the right range", () => {
  const dish = {
    place: "Example place",
    dish: "Example",
    low: "100",
    high: "200",
    ate: "1",
    of: "1",
    typed: true,
    guess: true,
    read: { published: null, saved: null, overwrite: null },
  };
  const cases = [
    { base: dish, patch: { ate: "0.5" }, low: 100, high: 200, guess: true },
    {
      base: dish,
      patch: { low: "120" },
      low: 120,
      high: 200,
      guess: undefined,
    },
    {
      base: {
        ...dish,
        typed: false,
        guess: false,
        read: {
          ...dish.read,
          saved: { low: 130, high: 230 },
          overwrite: {
            protein_g: null,
            carbs_g: null,
            fat_g: null,
            fiber_g: null,
          },
        },
      },
      patch: { low: "140" },
      low: 140,
      high: 230,
      guess: undefined,
    },
  ];
  for (const item of cases) {
    const result = sentDish(editCardDish(item.base, item.patch));
    assert.deepEqual(
      [result.low, result.high, result.guess],
      [item.low, item.high, item.guess],
    );
  }
});

test("an expired card locks the card but allows the chat to continue", async (context) => {
  const storage = new MemoryStorage();
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: {
      id: 1,
      state: "finished",
      result: {
        status: "limit_reached",
        reply: "",
        limit: "model_calls",
        rows: [],
      },
    },
    card_revision: 1,
    card: {
      local_day: "2025-12-31",
      dish_key: crypto.randomUUID(),
      read_only: true,
      rows: [
        {
          id: crypto.randomUUID(),
          logged: false,
          words: "Example food",
          reference: null,
          servings: 1,
          food: {
            name: "Example food",
            brand: null,
            serving: null,
            kcal: 100,
            eating_out_default: false,
            can_tag_eating_out: false,
          },
          on_hand: null,
        },
      ],
    },
  };
  storage.setItem("tare:chat-snapshot:1", JSON.stringify(snapshot));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  queryClient.setQueryData(["stored-chat", 1], snapshot);
  const routeTree = createRootRoute({
    component: () =>
      createElement(StoredChat, {
        person: { id: 1, username: "example" },
        online: true,
        records: [],
        replay: {} as OutboxReplay,
      }),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const markup = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RouterProvider, { router }),
    ),
  );
  const continuation = markup.match(/<button\b[^>]*>Continue<\/button>/)?.[0];
  const confirmation = markup.match(/<button\b[^>]*>Confirm<\/button>/)?.[0];
  assert.ok(continuation && !/\sdisabled(?:=|[ >])/.test(continuation));
  assert.ok(confirmation && /\sdisabled(?:=|[ >])/.test(confirmation));
  assert.match(markup, /<textarea[^>]*aria-label="Message"/);
});
