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
import type { OutboxReplay } from "../src/outbox-replay.ts";
import { StoredChatClient } from "../src/stored-chat-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { StoredChat } = await import("../src/stored-chat.tsx");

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
  ] as const) {
    const client = new StoredChatClient(1, new MemoryStorage(), async () =>
      Response.json({ error: { code } }, { status }),
    );
    await assert.rejects(client.send(1, "Retry this"));
    assert.equal(client.hasPending(), true);
    assert.equal(client.pending()[0]?.text, "Retry this");
  }
});
