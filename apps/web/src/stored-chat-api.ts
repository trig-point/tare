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
type Message = ReturnType<typeof chatStart.parse>;
type Turn = ReturnType<typeof chatTurn.parse>;
type Stored = {
  message: Message;
  state: "pending" | "accepted" | "refused";
  turn?: Turn;
  retryAfter?: number;
};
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
const readTimeoutMs = 15_000;
export const chatPollMs = 3_000;

export class StoredChatClient {
  private prefix: string;
  private snapshotKey: string;
  private person: number;
  private storage: StorageAccess | undefined;
  private memory = new Map<string, string>();
  private removed = new Set<string>();
  private fetcher: typeof fetch;
  constructor(
    person: number,
    storage?: StorageAccess,
    fetcher: typeof fetch = fetch,
  ) {
    this.person = person;
    try {
      this.storage = storage ?? globalThis.localStorage;
    } catch {
      this.storage = undefined;
    }
    this.fetcher = fetcher;
    this.prefix = `tare:chat-turn:${person}:`;
    this.snapshotKey = `tare:chat-snapshot:${person}`;
  }
  private get(key: string) {
    if (this.removed.has(key)) return null;
    if (this.memory.has(key)) return this.memory.get(key) ?? null;
    try {
      return this.storage?.getItem(key) ?? this.memory.get(key) ?? null;
    } catch {
      return this.memory.get(key) ?? null;
    }
  }
  private set(key: string, value: string) {
    this.removed.delete(key);
    this.memory.set(key, value);
    try {
      this.storage?.setItem(key, value);
      if (this.storage) this.memory.delete(key);
    } catch {}
  }
  private remove(key: string) {
    this.memory.delete(key);
    this.removed.add(key);
    try {
      this.storage?.removeItem(key);
    } catch {}
  }
  private entries(): { key: string; stored: Stored }[] {
    const keys = new Set(this.memory.keys());
    try {
      if (this.storage)
        for (let index = 0; index < this.storage.length; index++) {
          const key = this.storage.key(index);
          if (key) keys.add(key);
        }
    } catch {}
    return [...keys]
      .filter((key) => key.startsWith(this.prefix))
      .flatMap((key) => {
        try {
          const value = JSON.parse(this.get(key) ?? "null");
          const message = chatStart.safeParse(value?.message ?? value);
          if (!message.success) return [];
          const state =
            value?.state === "refused" || value?.state === "accepted"
              ? value.state
              : "pending";
          const turn = chatTurn.safeParse(value?.turn);
          return [
            {
              key,
              stored: {
                message: message.data,
                state,
                ...(turn.success ? { turn: turn.data } : {}),
                ...(typeof value?.retryAfter === "number" &&
                Number.isFinite(value.retryAfter)
                  ? { retryAfter: value.retryAfter }
                  : {}),
              } as Stored,
            },
          ];
        } catch {
          return [];
        }
      });
  }
  cached() {
    const value = this.get(this.snapshotKey);
    if (!value) return undefined;
    try {
      return chatSnapshot.parse(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  async call(
    path: string,
    method: string,
    body?: object,
    signal?: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(
      method === "GET" ? readTimeoutMs : turnTimeoutMs,
    );
    const response = await request(
      path,
      {
        method,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { "X-Tare-Person": String(this.person) },
        ...(body && { body: JSON.stringify(body) }),
      },
      this.fetcher,
    );
    if (!response.ok) {
      const value = await response.json().catch(() => null);
      throw new ApiError(response.status, value?.error?.code);
    }
    return response.status === 204 ? null : await response.json();
  }
  async read(signal?: AbortSignal) {
    const snapshot = chatSnapshot.parse(
      await this.call(agentChatPath, "GET", undefined, signal),
    );
    for (const { key, stored } of this.entries()) {
      if (
        stored.state === "accepted" &&
        stored.message.chat_id === snapshot.chat_id &&
        stored.turn &&
        snapshot.messages.some((message) => message.id === stored.turn?.id)
      )
        this.remove(key);
    }
    this.remember(snapshot);
    return snapshot;
  }
  async readAndRetry(
    flush: (snapshot: ChatSnapshot) => Promise<boolean>,
    signal?: AbortSignal,
    onUpdate?: (snapshot: ChatSnapshot) => void,
  ) {
    let snapshot = await this.read(signal);
    let refused: string | undefined;
    if (
      this.hasPending() &&
      (!snapshot.turn || snapshot.turn.state === "finished")
    ) {
      try {
        if (await flush(snapshot)) {
          await this.retry(snapshot.chat_id, onUpdate);
          snapshot = await this.read(signal);
        }
      } catch (error) {
        if (error instanceof ChatMessageRefused) refused = error.text;
        snapshot = this.cached() ?? snapshot;
      }
    }
    return { snapshot, refused };
  }
  remember(snapshot: ChatSnapshot) {
    this.set(this.snapshotKey, JSON.stringify(snapshot));
  }
  hasPending() {
    return this.entries().some(({ stored }) => stored.state !== "refused");
  }
  pending() {
    return this.entries()
      .filter(({ stored }) => stored.state !== "refused")
      .map(({ stored }) => stored.message);
  }
  refusals() {
    return this.entries()
      .filter(({ stored }) => stored.state === "refused")
      .map(({ key, stored }) => ({ key, text: stored.message.text }));
  }
  acknowledgeRefusal(key: string) {
    this.remove(key);
  }
  private async transmit(
    key: string,
    message: Message,
    onUpdate?: (snapshot: ChatSnapshot) => void,
  ) {
    let turn: Turn;
    try {
      turn = chatTurn.parse(
        await this.call(`${agentChatPath}/turn`, "POST", message),
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 429)
        this.set(
          key,
          JSON.stringify({
            message,
            state: "pending",
            retryAfter: Date.now() + chatPollMs,
          }),
        );
      if (
        error instanceof ApiError &&
        ((error.status >= 400 &&
          error.status < 500 &&
          ![408, 429].includes(error.status) &&
          error.code !== "turn_active") ||
          error.code === "no_agent_configured" ||
          error.code === "agent_key_required")
      ) {
        this.set(key, JSON.stringify({ message, state: "refused" }));
        throw new ChatMessageRefused(message.text);
      }
      throw error;
    }
    this.set(key, JSON.stringify({ message, state: "accepted", turn }));
    const cached = this.cached();
    if (cached?.chat_id === message.chat_id) {
      const next = { ...cached, turn };
      this.remember(next);
      onUpdate?.(next);
    }
    return turn;
  }
  async send(
    chat_id: number,
    text: string,
    stored?: () => void,
    onUpdate?: (snapshot: ChatSnapshot) => void,
  ) {
    const message = chatStart.parse({
      chat_id,
      text,
      client_message_id: clientId(crypto),
    });
    const key = this.prefix + message.client_message_id;
    this.set(key, JSON.stringify({ message, state: "pending" }));
    stored?.();
    return this.transmit(key, message, onUpdate);
  }
  async retry(chat: number, onUpdate?: (snapshot: ChatSnapshot) => void) {
    for (const { key, stored } of this.entries()) {
      if (stored.state === "refused") continue;
      if (stored.retryAfter !== undefined && Date.now() < stored.retryAfter)
        continue;
      if (stored.message.chat_id !== chat) {
        this.set(key, JSON.stringify({ ...stored, state: "refused" }));
        throw new ChatMessageRefused(stored.message.text);
      }
      await this.transmit(key, stored.message, onUpdate);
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
