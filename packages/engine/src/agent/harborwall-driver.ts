import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { createEgressPredicate } from "../pantry/egress.ts";
import {
  discardBody,
  readVendorJson,
  unsafeVendorUrl,
  vendorSignal,
} from "../sources/vendor-request.ts";
import { modelCallTimeoutMs } from "./client.ts";
import { agentLimits } from "./contract.ts";
import { assertChatDefinition, buildDefinition } from "./definition.ts";
import type {
  AgentDriver,
  AgentProgress,
  AgentSettlement,
  AgentTurnOutcome,
  AgentTurnProgress,
} from "./driver.ts";

const contractVersion = "1";
const pollMs = 200;
const printable = /^[!-~]+$(?![\s\S])/;
const id = z.string().min(1);
const positive = z.int().positive();
const pinned = z.object({
  appId: id,
  definitionVersion: positive,
  sourceHash: id.optional(),
});
const capabilities = pinned.extend({
  contractVersion: z.literal(contractVersion),
  capabilities: z.object({
    agent: z.literal(true),
    toolCallbacks: z.literal(true),
  }),
  limits: z.object({ maxBodyBytes: positive, maxContextNoteBytes: positive }),
});
const reasons = z.enum(["completed", "tool_ended_turn", "stopped", "failed"]);
const conversation = pinned.extend({
  conversationId: id,
  activeTurnId: id.nullable(),
  lastTurn: z
    .object({
      turnId: id,
      status: z.union([z.literal("running"), reasons]),
      finishedAt: z.string().nullable(),
    })
    .nullable(),
});
const started = z.object({
  conversationId: id,
  turnId: id,
  idempotent: z.boolean(),
});
const turnEvent = z.object({ turnId: id });
const event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), turnId: id.optional() }),
  turnEvent.extend({ type: z.literal("text_delta"), delta: z.string() }),
  turnEvent.extend({
    type: z.literal("tool_call"),
    callId: id,
    name: id,
    args: z.unknown(),
  }),
  turnEvent.extend({ type: z.literal("turn_done"), reason: reasons }),
  z.object({ type: z.literal("error"), code: id, turnId: id.optional() }),
]);
const events = z.object({
  events: z.array(
    z.object({
      eventId: positive,
      conversationId: id,
      turnId: id.optional(),
      event,
    }),
  ),
});
const toolResult = z.object({
  accepted: z.literal(true),
  endedTurn: z.boolean(),
});
const deletion = z.object({
  deleted: z.literal(true),
  conversationId: id,
  purgeStatus: z.enum(["purged", "purge_pending"]),
});
const stopped = z.object({ stopped: z.literal(true) });
const errorBody = z.object({ error: z.object({ code: z.string() }) });
const handledErrors = {
  invalid_api_key: 401,
  not_found: 404,
  definition_mismatch: 409,
  idempotency_conflict: 409,
  cursor_expired: 410,
  rate_limited: 429,
} as const;
class HarborwallError extends Error {}
const hasCode = (error: unknown, code: string) =>
  error instanceof HarborwallError && error.message === code;

const outcome = (
  status: AgentTurnOutcome["status"],
  reply = "",
  limit: AgentTurnOutcome["limit"] = null,
): AgentTurnOutcome => ({ status, reply, limit });

function finished(reason: z.infer<typeof reasons>, reply: string | undefined) {
  switch (reason) {
    case "tool_ended_turn":
      return outcome("ok", reply?.trim());
    case "completed":
      if (reply === undefined) return outcome("agent_incomplete");
      return reply.trim()
        ? outcome("ok", reply.trim())
        : outcome("agent_invalid_response");
    case "stopped":
      return outcome("aborted");
    case "failed":
      return outcome("agent_failed");
  }
}

interface HarborwallOptions {
  address: string;
  apiKey: string;
  appUserId: string;
  access?: { clientId: string; secret: string };
  unsafe?: (value: string) => boolean;
}

function endpoint(address: string) {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (
    !url ||
    !/^https?:\/\/[^/@]+/i.test(address) ||
    /[?#\\\s]/.test(address) ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
  )
    throw new HarborwallError("invalid_address");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/api/app/v${contractVersion}`;
}

function segment(value: string) {
  if (value === "." || value === ".." || !value.isWellFormed())
    throw new HarborwallError("invalid_response");
  return encodeURIComponent(value);
}
const chatPath = (chat: string) => `/conversations/${segment(chat)}`;

export function createHarborwallDriver(
  options: HarborwallOptions,
  fetcher = fetch,
): AgentDriver {
  const { address, appUserId, apiKey, access } = options;
  if (appUserId.length > 128 || !printable.test(appUserId))
    throw new HarborwallError("invalid_app_user_id");
  const secrets = access ? [apiKey, access.clientId, access.secret] : [apiKey];
  if (secrets.some((secret) => !printable.test(secret)))
    throw new HarborwallError("invalid_credentials");
  const guards = secrets.map((secret) => createEgressPredicate(secret));
  const unsafe = (value: string) =>
    guards.some((guard) => guard(value)) || Boolean(options.unsafe?.(value));
  const base = endpoint(address);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${apiKey}`,
    "X-Harborwall-App-User-Id": appUserId,
    "X-Harborwall-Contract-Version": contractVersion,
    ...(access && {
      "CF-Access-Client-Id": access.clientId,
      "CF-Access-Client-Secret": access.secret,
    }),
  };
  const definition = buildDefinition();
  const expectedDefinitionVersion = definition.definitionVersion;
  const active = new Map<string, AbortController>();

  const verifyPin = (remote: z.infer<typeof pinned>) => {
    if (
      remote.appId !== definition.appId ||
      remote.definitionVersion !== expectedDefinitionVersion ||
      remote.sourceHash !== definition.sourceHash
    )
      throw new HarborwallError("definition_mismatch");
  };

  async function call<Result>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    schema: z.ZodType<Result>,
    signal?: AbortSignal,
    payload?: object,
  ): Promise<Result> {
    const url = new URL(base + path);
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (unsafeVendorUrl(url, unsafe) || (body !== undefined && unsafe(body)))
      throw new HarborwallError("request_failed");
    const deadline = vendorSignal({ signal }, modelCallTimeoutMs);
    let response: Response;
    try {
      const init: RequestInit & { duplex: "half" } = {
        method,
        redirect: "manual",
        signal: deadline,
        duplex: "half",
        headers: {
          ...headers,
          ...(body && { "Content-Type": "application/json" }),
        },
        // A stream prevents fetch from replaying a POST on HTTP 421.
        body: body === undefined ? undefined : new Blob([body]).stream(),
      };
      response = await fetcher(url, init);
    } catch {
      throw new HarborwallError("unreachable");
    }
    if (response.status >= 300 && response.status < 400) {
      discardBody(response);
      throw new HarborwallError("request_failed");
    }
    let raw: unknown;
    try {
      raw = await readVendorJson(response, deadline);
    } catch (error) {
      discardBody(response);
      throw new HarborwallError(
        error instanceof TypeError ? "unreachable" : "invalid_response",
      );
    }
    if (!response.ok) {
      const code = errorBody.safeParse(raw).data?.error.code;
      const match = Object.entries(handledErrors).find(
        ([known, status]) => known === code && status === response.status,
      );
      throw new HarborwallError(match?.[0] ?? "request_failed");
    }
    if (unsafe(JSON.stringify(raw)))
      throw new HarborwallError("invalid_response");
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new HarborwallError("invalid_response");
    return parsed.data;
  }

  async function retry<Result>(
    signal: AbortSignal,
    request: () => Promise<Result>,
  ) {
    try {
      return await request();
    } catch (error) {
      if (!hasCode(error, "unreachable") || signal.aborted) throw error;
      return request();
    }
  }

  async function readConversation(chat: string, signal?: AbortSignal) {
    const remote = await call("GET", chatPath(chat), conversation, signal);
    if (remote.conversationId !== chat)
      throw new HarborwallError("invalid_response");
    return remote;
  }

  async function checkCapabilities(signal?: AbortSignal) {
    const remote = await call("GET", "/capabilities", capabilities, signal);
    verifyPin(remote);
    return remote.limits;
  }

  function readState(
    remote: z.infer<typeof conversation>,
    position: AgentProgress,
  ): AgentSettlement {
    const turn = position.kind === "turn" ? position.turn : remote.activeTurnId;
    if (!turn) return { kind: "unknown" };
    const progress: AgentTurnProgress =
      position.kind === "turn" ? position : { ...position, kind: "turn", turn };
    if (progress.reply && unsafe(progress.reply))
      throw new HarborwallError("invalid_response");
    if (remote.activeTurnId === turn) return { kind: "active", progress };
    if (
      remote.lastTurn?.turnId !== turn ||
      remote.lastTurn.status === "running" ||
      !remote.lastTurn.finishedAt
    )
      return { kind: "unknown" };
    const reason = remote.lastTurn.status;
    const reply = progress.replyComplete ? progress.reply : undefined;
    return { kind: "finished", progress, outcome: finished(reason, reply) };
  }

  return {
    history: "remote",
    definitionHash: definition.sourceHash,
    contextByteLimit: definition.limits.maxContextNoteBytes,

    async runTurn(request, save) {
      assertChatDefinition(request.definitionHash);
      const { resume, budget, tools } = request;
      const text = request.messages.at(-1);
      if (text?.role !== "user" || !request.messageId)
        return outcome("agent_invalid_response");
      const payload = {
        clientMessageId: request.messageId,
        text: text.content,
        expectedDefinitionVersion,
        ...(request.context && { contextNote: request.context }),
      };
      const controller = new AbortController();
      const signal = AbortSignal.any([budget.signal, controller.signal]);
      let activeKey: string | undefined;
      try {
        const limits = await checkCapabilities(signal);
        const contextLimit = Math.min(
          limits.maxContextNoteBytes,
          definition.limits.maxContextNoteBytes,
        );
        if (
          Buffer.byteLength(request.context) > contextLimit ||
          Buffer.byteLength(JSON.stringify(payload)) > limits.maxBodyBytes
        )
          return outcome("agent_invalid_response");
        const existing =
          resume && (await readConversation(resume.chat, signal));
        const remote =
          existing ??
          (await call("POST", "/conversations", conversation, signal, {
            expectedDefinitionVersion,
          }));
        const chat = remote.conversationId;
        const path = chatPath(chat);
        if (!existing) await save({ kind: "chat", chat, event: 0 });
        verifyPin(remote);
        const turn = await retry(signal, () =>
          call("POST", `${path}/turns`, started, signal, payload),
        );
        if (turn.conversationId !== chat)
          throw new HarborwallError("invalid_response");
        const key = `${path}/turns/${segment(turn.turnId)}`;
        if (active.has(key)) return outcome("agent_failed");
        active.set(key, controller);
        activeKey = key;
        const progress: AgentTurnProgress = {
          kind: "turn",
          chat,
          turn: turn.turnId,
          event: resume?.event ?? 0,
          reply: "",
        };
        let position =
          resume?.kind === "turn" && resume.turn === turn.turnId
            ? resume
            : progress;
        if (position.reply && unsafe(position.reply))
          throw new HarborwallError("invalid_response");
        await save(position);
        if (turn.idempotent && position.replyComplete && existing) {
          const state = readState(existing, position);
          if (state.kind === "finished") return state.outcome;
        }
        let replayRetained = false;
        let calls = 0;
        while (!signal.aborted) {
          let page: z.infer<typeof events>;
          try {
            const query = replayRetained
              ? ""
              : `?afterEventId=${position.event}`;
            page = await retry(signal, () =>
              call("GET", `${path}/events${query}`, events, signal),
            );
          } catch (error) {
            if (!hasCode(error, "cursor_expired") || replayRetained)
              throw error;
            const state = readState(
              await readConversation(chat, signal),
              position,
            );
            if (state.kind !== "active")
              return state.kind === "finished"
                ? state.outcome
                : outcome("agent_incomplete");
            replayRetained = true;
            if (!position.replyComplete) {
              // Retention may have removed unseen text for this turn.
              position = { ...position, reply: undefined };
              await save(position);
            }
            continue;
          }
          const previous = position.event;
          for (const envelope of page.events) {
            signal.throwIfAborted();
            if (envelope.conversationId !== chat)
              throw new HarborwallError("invalid_response");
            if (envelope.eventId <= position.event) continue;
            const event = envelope.event;
            if (
              event.turnId &&
              envelope.turnId &&
              event.turnId !== envelope.turnId
            )
              throw new HarborwallError("invalid_response");
            const owner = event.turnId ?? envelope.turnId;
            position = { ...position, event: envelope.eventId };
            if (owner && owner !== position.turn) {
              await save(position);
              continue;
            }
            if (event.type === "error") {
              if (event.code === "turn_timeout")
                return outcome("limit_reached", "", "turn_time");
              return outcome(
                event.code === "key_revoked"
                  ? "agent_key_required"
                  : "agent_failed",
              );
            }
            if (event.type === "text_delta" && position.reply !== undefined) {
              const reply = position.reply + event.delta;
              if (unsafe(reply)) throw new HarborwallError("invalid_response");
              position = { ...position, reply };
            }
            if (event.type === "tool_call") {
              const exceeded = ++calls > agentLimits.toolCalls;
              const blocked = tools.check?.();
              if (exceeded || blocked) {
                await call("POST", `${key}/stop`, stopped, signal);
                return blocked
                  ? outcome(blocked)
                  : outcome("limit_reached", "", "tool_calls");
              }
              const schema = Object.hasOwn(tools.schemas, event.name)
                ? tools.schemas[event.name]
                : undefined;
              const parsed = schema?.safeParse(event.args);
              const result = parsed?.success
                ? await tools.execute(event.name, parsed.data, {
                    callId: event.callId,
                    reply: position.reply?.trim() ?? "",
                    signal,
                  })
                : null;
              const reply = result
                ? {
                    ok: true,
                    result: result.output,
                    ...(result.endTurn && { endTurn: true }),
                  }
                : { ok: false, error: "invalid_arguments" };
              const resultPath = `${path}/tool-results/${segment(event.callId)}`;
              const accepted = await retry(signal, () =>
                call("POST", resultPath, toolResult, signal, reply),
              );
              if (accepted.endedTurn !== Boolean(result?.endTurn))
                throw new HarborwallError("invalid_response");
              if (accepted.endedTurn)
                position = { ...position, replyComplete: true };
            }
            if (event.type === "turn_done") {
              await save({ ...position, replyComplete: true });
              return finished(event.reason, position.reply);
            }
            await save(position);
          }
          if (position.event === previous)
            await delay(pollMs, undefined, { signal });
          else replayRetained = false;
        }
      } catch (error) {
        if (!signal.aborted) {
          if (hasCode(error, "rate_limited"))
            return outcome("agent_rate_limited");
          throw error instanceof HarborwallError
            ? error
            : new HarborwallError("request_failed");
        }
      } finally {
        if (activeKey !== undefined) active.delete(activeKey);
      }
      return budget.caller.aborted || controller.signal.aborted
        ? outcome("aborted")
        : outcome("limit_reached", "", "turn_time");
    },

    async settle(position) {
      try {
        const remote = await readConversation(position.chat);
        return readState(remote, position);
      } catch (error) {
        if (hasCode(error, "not_found")) return { kind: "missing" };
        throw error;
      }
    },

    async stop(position) {
      const key = `${chatPath(position.chat)}/turns/${segment(position.turn)}`;
      active.get(key)?.abort();
      await call("POST", `${key}/stop`, stopped);
    },

    async deleteChat(chat) {
      try {
        const result = await call("DELETE", chatPath(chat), deletion);
        if (result.conversationId !== chat)
          throw new HarborwallError("invalid_response");
        if (result.purgeStatus !== "purged")
          throw new HarborwallError("purge_pending");
      } catch (error) {
        if (!hasCode(error, "not_found")) throw error;
      }
    },

    async test(signal) {
      assertChatDefinition();
      await checkCapabilities(signal);
    },
  };
}
