import {
  agentChatCardPath,
  agentChatPath,
  chatSnapshot,
  chatStart,
  chatTurn,
} from "../../../packages/engine/src/agent/chat-contract.ts";
import { turnTimeoutMs } from "./agent-chat-api.ts";
import { ApiError, request } from "./api.ts";
import { clientId } from "./outbox-store.ts";

export type ChatSnapshot = ReturnType<typeof chatSnapshot.parse>;
export class ChatMessageRefused extends Error {
  text: string;
  constructor(text: string) {
    super("Message not sent");
    this.text = text;
  }
}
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
        ...(method !== "GET" && { signal: AbortSignal.timeout(turnTimeoutMs) }),
        headers: { "X-Tare-Person": String(this.person) },
        ...(body && { body: JSON.stringify(body) }),
      },
      this.fetcher,
    );
    if (!response.ok) {
      const value = await response.json().catch(() => null);
      throw new ApiError(response.status, value?.error?.code);
    }
    const value = response.status === 204 ? null : await response.json();
    return value;
  }

  async read() {
    const snapshot = chatSnapshot.parse(await this.call(agentChatPath, "GET"));
    this.remember(snapshot);
    return snapshot;
  }

  async readAndRetry(flush: (snapshot: ChatSnapshot) => Promise<boolean>) {
    let snapshot = await this.read();
    let refused: string | undefined;
    if (
      this.hasPending() &&
      (!snapshot.turn || snapshot.turn.state === "finished")
    ) {
      try {
        if (await flush(snapshot)) {
          await this.retry(snapshot.chat_id);
          snapshot = await this.read();
        }
      } catch (error) {
        if (error instanceof ChatMessageRefused) refused = error.text;
      }
    }
    return { snapshot, refused };
  }

  remember(snapshot: ChatSnapshot) {
    this.storage.setItem(this.snapshotKey, JSON.stringify(snapshot));
  }

  hasPending() {
    return Array.from({ length: this.storage.length }, (_, index) =>
      this.storage.key(index),
    ).some((key) => key?.startsWith(this.prefix));
  }

  pending() {
    return Array.from({ length: this.storage.length }, (_, index) =>
      this.storage.key(index),
    ).flatMap((key) => {
      if (!key?.startsWith(this.prefix)) return [];
      const value = this.storage.getItem(key);
      if (!value) return [];
      try {
        const result = chatStart.safeParse(JSON.parse(value));
        return result.success ? [result.data] : [];
      } catch {
        return [];
      }
    });
  }

  private async transmit(
    key: string,
    message: ReturnType<typeof chatStart.parse>,
  ) {
    let result: ReturnType<typeof chatTurn.parse>;
    try {
      result = chatTurn.parse(
        await this.call(`${agentChatPath}/turn`, "POST", message),
      );
    } catch (error) {
      if (
        error instanceof ApiError &&
        ((error.status >= 400 &&
          error.status < 500 &&
          error.code !== "turn_active") ||
          error.code === "no_agent_configured" ||
          error.code === "agent_key_required")
      ) {
        this.storage.removeItem(key);
        throw new ChatMessageRefused(message.text);
      }
      throw error;
    }
    this.storage.removeItem(key);
    return result;
  }

  async send(chat_id: number, text: string, stored?: () => void) {
    const message = chatStart.parse({
      chat_id,
      text,
      client_message_id: clientId(crypto),
    });
    const key = this.prefix + message.client_message_id;
    this.storage.setItem(key, JSON.stringify(message));
    stored?.();
    return this.transmit(key, message);
  }

  async retry(chat: number) {
    const keys = Array.from({ length: this.storage.length }, (_, index) =>
      this.storage.key(index),
    ).filter((key): key is string => !!key?.startsWith(this.prefix));
    for (const key of keys) {
      const value = this.storage.getItem(key);
      if (value === null) continue;
      const message = chatStart.parse(JSON.parse(value));
      if (message.chat_id !== chat) {
        this.storage.removeItem(key);
        throw new ChatMessageRefused(message.text);
      }
      await this.transmit(key, message);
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
