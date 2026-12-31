import assert from "node:assert/strict";
import { StoredChatClient } from "../src/stored-chat-api.ts";
import { test } from "./support.mts";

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

test("a lost send is retried with the same ID and a reply appears on return", async () => {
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
  await assert.rejects(first.send(1, "Example"));
  const returning = new StoredChatClient(1, storage, fetcher);
  await returning.retry(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.client_message_id, sent[1]?.client_message_id);
  assert.equal(
    (await returning.read()).messages.at(-1)?.content,
    "Example reply",
  );
  assert.equal(storage.length, 1);
});
