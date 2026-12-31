import {
  agentChatCardPath,
  agentChatPath,
  chatSnapshot,
  chatStart,
  chatTurn,
} from "../../../packages/engine/src/agent/chat-contract.ts";
import { ApiError, request } from "./api.ts";
import { clientId } from "./outbox-store.ts";

export type ChatSnapshot = ReturnType<typeof chatSnapshot.parse>;
type StorageAccess = Pick<
  Storage,
  "length" | "key" | "getItem" | "setItem" | "removeItem"
>;

export class StoredChatClient {
  private prefix: string;
  private snapshotKey: string;
  private person: number;
  private storage: StorageAccess;
  private fetcher: typeof fetch;
  constructor(
    person: number,
    storage: StorageAccess = localStorage,
    fetcher: typeof fetch = fetch,
  ) {
    this.person = person;
    this.storage = storage;
    this.fetcher = fetcher;
    this.prefix = `tare:chat-turn:${person}:`;
    this.snapshotKey = `tare:chat-snapshot:${person}`;
  }

  cached() {
    const value = this.storage.getItem(this.snapshotKey);
    if (!value) return undefined;
    try {
      return chatSnapshot.parse(JSON.parse(value));
    } catch {
      return undefined;
    }
  }

  async call(path: string, method: string, body?: object) {
    const response = await request(
      path,
      {
        method,
        headers: { "X-Tare-Person": String(this.person) },
        ...(body && { body: JSON.stringify(body) }),
      },
      this.fetcher,
    );
    const value = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new ApiError(response.status, value?.error?.code);
    return value;
  }

  async read() {
    const snapshot = chatSnapshot.parse(await this.call(agentChatPath, "GET"));
    this.remember(snapshot);
    return snapshot;
  }

  remember(snapshot: ChatSnapshot) {
    this.storage.setItem(this.snapshotKey, JSON.stringify(snapshot));
  }

  hasPending() {
    return Array.from({ length: this.storage.length }, (_, index) =>
      this.storage.key(index),
    ).some((key) => key?.startsWith(this.prefix));
  }

  private async transmit(
    key: string,
    message: ReturnType<typeof chatStart.parse>,
  ) {
    const result = chatTurn.parse(
      await this.call(`${agentChatPath}/turn`, "POST", message),
    );
    this.storage.removeItem(key);
    return result;
  }

  async send(chat_id: number, text: string) {
    const message = chatStart.parse({
      chat_id,
      text,
      client_message_id: clientId(crypto),
    });
    const key = this.prefix + message.client_message_id;
    this.storage.setItem(key, JSON.stringify(message));
    return this.transmit(key, message);
  }

  async retry(chat: number) {
    const keys = Array.from({ length: this.storage.length }, (_, index) =>
      this.storage.key(index),
    ).filter(
      (key): key is string => !!key?.startsWith(this.prefix),
    );
    for (const key of keys) {
      const value = this.storage.getItem(key);
      if (value === null) continue;
      const message = chatStart.parse(JSON.parse(value));
      if (message.chat_id === chat) await this.transmit(key, message);
    }
  }

  async edit(input: object) {
    const snapshot = chatSnapshot.parse(
      await this.call(agentChatCardPath, "PATCH", input),
    );
    this.remember(snapshot);
    return snapshot;
  }

  async stop(chat_id: number, turn_id: number) {
    await this.call(`${agentChatPath}/stop`, "POST", { chat_id, turn_id });
  }
}
