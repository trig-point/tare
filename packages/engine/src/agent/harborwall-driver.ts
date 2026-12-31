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
import {
  AgentDefinitionMismatch,
  assertChatDefinition,
  buildDefinition,
} from "./definition.ts";
import type {
  AgentDriver,
  AgentProgress,
  AgentSettlement,
  AgentTurnOutcome,
  AgentTurnProgress,
} from "./driver.ts";

const contractVersion = "1";
const pollMs = 200;
const maxPollMs = 1_000;
const stopTimeoutMs = 2_000;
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
const textDelta = turnEvent.extend({ delta: z.string() });
const toolCall = turnEvent.extend({ callId: id, name: id, args: z.unknown() });
const turnDone = turnEvent.extend({ reason: reasons });
const turnError = z.object({ code: id });
const events = z.object({
  events: z.array(
    z.object({
      eventId: positive,
      conversationId: id,
      turnId: id.optional(),
      event: z.looseObject({ type: id, turnId: id.optional() }),
    }),
  ),
});
const toolResult = z.object({
  accepted: z.literal(true),
  endedTurn: z.boolean().optional(),
});
const deletion = z.object({
  deleted: z.literal(true),
  conversationId: id,
  purgeStatus: z.enum(["purged", "purge_pending"]),
});
const stopped = z.object({ stopped: z.literal(true) });
const errorBody = z.object({
  error: z.object({ code: id, message: z.string() }),
});
const handledErrors = {
  not_found: 404,
  definition_mismatch: 409,
  idempotency_conflict: 409,
  turn_in_progress: 409,
  worker_node_offline: 503,
  claude_route_unavailable: 503,
  cursor_expired: 410,
} as const;
export class HarborwallError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.httpStatus = httpStatus;
  }
}
type StartRefusalStatus =
  | "aborted"
  | "agent_failed"
  | "agent_invalid_response"
  | "agent_key_required"
  | "agent_rate_limited";

export class HarborwallStartUnavailable extends HarborwallError {
  readonly status: StartRefusalStatus;

  constructor(message: string, status: StartRefusalStatus) {
    super(message);
    this.status = status;
  }
}
const hasCode = (error: unknown, code: string) =>
  error instanceof HarborwallError && error.message === code;
const gatewayFailure = (status: number) => [502, 503, 504].includes(status);

const clientRefusal = (status: number) =>
  status >= 400 && status < 500 && status !== 408;

function definiteRefusal(
  error: unknown,
): error is HarborwallError | AgentDefinitionMismatch {
  if (error instanceof AgentDefinitionMismatch) return true;
  if (!(error instanceof HarborwallError)) return false;
  return (
    clientRefusal(error.httpStatus ?? 0) ||
    error.message === "request_blocked" ||
    error.message === "worker_node_offline" ||
    error.message === "claude_route_unavailable"
  );
}

const outcome = (
  status: AgentTurnOutcome["status"],
  reply: string = "",
  limit: AgentTurnOutcome["limit"] = null,
): AgentTurnOutcome => ({ status, reply, limit });

function finalText(position: AgentTurnProgress) {
  return position.waitingForReply && position.reply !== undefined
    ? ""
    : position.reply;
}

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

export interface HarborwallOptions {
  address: string;
  apiKey: string;
  appUserId: string;
  access?: { clientId: string; secret: string };
  unsafe?: (value: string) => boolean;
}

export function isHarborwallLoopback(hostname: string) {
  return ["127.0.0.1", "[::1]", "localhost"].includes(hostname);
}

function endpoint(address: string) {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (
    !url ||
    !/^https?:\/\/[^/@]+/i.test(address) ||
    /[?#\\\s]/.test(address) ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !isHarborwallLoopback(url.hostname))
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
  wait: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) =>
    delay(ms, undefined, { signal }),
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
      throw new AgentDefinitionMismatch();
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
      throw new HarborwallError("request_blocked");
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
      throw new HarborwallError("request_failed", response.status);
    }
    const refusal = {
      401: "invalid_api_key",
      408: "unreachable",
      413: "payload_too_large",
      429: "rate_limited",
    }[response.status];
    if (refusal) {
      discardBody(response);
      throw new HarborwallError(refusal, response.status);
    }
    let raw: unknown;
    try {
      raw = await readVendorJson(response, deadline);
    } catch (error) {
      discardBody(response);
      if (clientRefusal(response.status))
        throw new HarborwallError("request_failed", response.status);
      throw new HarborwallError(
        deadline.aborted ||
          error instanceof TypeError ||
          gatewayFailure(response.status)
          ? "unreachable"
          : "invalid_response",
        response.status,
      );
    }
    if (!response.ok) {
      const code = errorBody.safeParse(raw).data?.error.code;
      const match = Object.entries(handledErrors).find(
        ([known, status]) => known === code && status === response.status,
      );
      if (match?.[0] === "definition_mismatch")
        throw new AgentDefinitionMismatch();
      if (!match && gatewayFailure(response.status))
        throw new HarborwallError("unreachable");
      throw new HarborwallError(
        match?.[0] ?? "request_failed",
        response.status,
      );
    }
    if (unsafe(JSON.stringify(raw)))
      throw new HarborwallError("invalid_response");
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new HarborwallError("invalid_response");
    return parsed.data;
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
    const reply = progress.replyComplete ? finalText(progress) : undefined;
    const result = progress.endTurnAccepted
      ? outcome("ok", progress.reply?.trim())
      : finished(reason, reply);
    return { kind: "finished", progress, outcome: result };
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
      let acceptedOutcome: AgentTurnOutcome | undefined;
      let checkpointed = false;
      let turnStarted = false;
      let submitUncertain = false;
      let nextPause = pollMs;
      async function pause(reason: string) {
        signal.throwIfAborted();
        if (budget.deadline - budget.clock.now().getTime() <= nextPause)
          throw new HarborwallError(reason);
        await wait(nextPause, signal);
        nextPause = Math.min(nextPause * 2, maxPollMs);
      }

      async function retryTurnCall<Result>(
        send: () => Promise<Result>,
        postingTurn = false,
      ) {
        while (true) {
          try {
            return await send();
          } catch (error) {
            if (postingTurn && !definiteRefusal(error)) submitUncertain = true;
            if (
              !(error instanceof HarborwallError) ||
              (error.message !== "rate_limited" &&
                error.message !== "unreachable" &&
                !(postingTurn && error.message === "turn_in_progress"))
            )
              throw error;
            try {
              await pause(error.message);
              signal.throwIfAborted();
            } catch (pauseError) {
              if (postingTurn && !submitUncertain) throw error;
              throw pauseError;
            }
          }
        }
      }

      async function endEarly(result: AgentTurnOutcome) {
        if (activeKey && !budget.caller.aborted && !controller.signal.aborted) {
          const stopSignal = vendorSignal(
            { signal: budget.caller },
            stopTimeoutMs,
          );
          await call("POST", `${activeKey}/stop`, stopped, stopSignal).catch(
            () => undefined,
          );
        }
        return acceptedOutcome ?? result;
      }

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
        let existing: z.infer<typeof conversation> | undefined;
        if (resume) {
          try {
            existing = await readConversation(resume.chat, signal);
          } catch (error) {
            if (!hasCode(error, "not_found")) throw error;
          }
        }
        const remote =
          existing ??
          (await call("POST", "/conversations", conversation, signal, {
            expectedDefinitionVersion,
          }));
        const chat = remote.conversationId;
        const path = chatPath(chat);
        const eventId = existing ? (resume?.event ?? 0) : 0;
        await save({ kind: "chat", chat, event: eventId });
        checkpointed = true;
        verifyPin(remote);
        const turn = await retryTurnCall(
          () => call("POST", `${path}/turns`, started, signal, payload),
          true,
        );
        turnStarted = true;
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
          event: eventId,
          reply: "",
        };
        const resumed =
          resume?.kind === "turn" &&
          resume.chat === chat &&
          resume.turn === turn.turnId;
        let position = resumed ? resume : progress;
        if (position.reply && unsafe(position.reply))
          throw new HarborwallError("invalid_response");
        await save(position);
        if (position.endTurnAccepted)
          acceptedOutcome = outcome("ok", position.reply?.trim());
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
            page = await retryTurnCall(() =>
              call("GET", `${path}/events${query}`, events, signal),
            );
          } catch (error) {
            if (!hasCode(error, "cursor_expired") || replayRetained)
              throw error;
            const state = readState(
              await retryTurnCall(() => readConversation(chat, signal)),
              position,
            );
            if (resumed && state.kind === "finished") return state.outcome;
            if (state.kind !== "active" && state.kind !== "finished")
              return outcome("agent_incomplete");
            replayRetained = true;
            if (resumed && !position.replyComplete) {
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
            nextPause = pollMs;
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
              const { code } = turnError.parse(event);
              await save(position);
              if (code === "turn_timeout")
                return await endEarly(
                  outcome("limit_reached", "", "turn_time"),
                );
              if (code === "key_revoked")
                return await endEarly(outcome("agent_key_required"));
              return acceptedOutcome
                ? await endEarly(acceptedOutcome)
                : outcome("agent_failed");
            }
            if (event.type === "question") {
              await save(position);
              return await endEarly(outcome("agent_failed"));
            }
            if (event.type === "text_delta" && position.reply !== undefined) {
              const { delta } = textDelta.parse(event);
              const reply = position.waitingForReply
                ? delta
                : position.reply + delta;
              if (unsafe(reply)) throw new HarborwallError("invalid_response");
              position = { ...position, reply, waitingForReply: false };
            }
            if (event.type === "tool_call") {
              const exceeded = ++calls > agentLimits.toolCalls;
              const blocked = tools.check?.();
              if (exceeded || blocked) {
                return await endEarly(
                  blocked
                    ? outcome(blocked)
                    : outcome("limit_reached", "", "tool_calls"),
                );
              }
              const { name, args, callId } = toolCall.parse(event);
              const schema = Object.hasOwn(tools.schemas, name)
                ? tools.schemas[name]
                : undefined;
              const parsed = schema?.safeParse(args);
              const result = parsed?.success
                ? await tools.execute(name, parsed.data, {
                    callId,
                    reply: finalText(position)?.trim() ?? "",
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
              const resultPath = `${path}/tool-results/${segment(callId)}`;
              const accepted = await retryTurnCall(() =>
                call("POST", resultPath, toolResult, signal, reply),
              );
              if (
                accepted.endedTurn !== undefined &&
                accepted.endedTurn !== Boolean(result?.endTurn)
              )
                throw new HarborwallError("invalid_response");
              if (result?.endTurn) {
                const acceptedText = position.reply?.trim() ?? "";
                acceptedOutcome = outcome("ok", acceptedText);
                position = {
                  ...position,
                  reply: acceptedText,
                  waitingForReply: false,
                  replyComplete: true,
                  endTurnAccepted: true,
                };
              } else {
                position = { ...position, waitingForReply: true };
              }
            }
            if (event.type === "turn_done") {
              const { reason } = turnDone.parse(event);
              await save({ ...position, replyComplete: true });
              return acceptedOutcome ?? finished(reason, finalText(position));
            }
            await save(position);
          }
          if (position.event === previous) await pause("turn_timeout");
          else {
            nextPause = pollMs;
            replayRetained = false;
          }
        }
      } catch (error) {
        if (error instanceof AgentDefinitionMismatch) {
          if (submitUncertain) error.submitUncertain = true;
          throw error;
        }
        if (
          checkpointed &&
          !turnStarted &&
          !submitUncertain &&
          definiteRefusal(error)
        ) {
          const status = budget.caller.aborted
            ? "aborted"
            : hasCode(error, "rate_limited")
              ? "agent_rate_limited"
              : hasCode(error, "invalid_api_key")
                ? "agent_key_required"
                : hasCode(error, "payload_too_large")
                  ? "agent_invalid_response"
                  : "agent_failed";
          throw new HarborwallStartUnavailable(error.message, status);
        }
        if (hasCode(error, "invalid_api_key"))
          return acceptedOutcome ?? outcome("agent_key_required");
        if (budget.caller.aborted || controller.signal.aborted)
          return outcome("aborted");
        if (hasCode(error, "rate_limited"))
          return await endEarly(outcome("agent_rate_limited"));
        if (signal.aborted || hasCode(error, "turn_timeout"))
          return await endEarly(outcome("limit_reached", "", "turn_time"));
        if (acceptedOutcome) return await endEarly(acceptedOutcome);
        throw error instanceof HarborwallError
          ? error
          : new HarborwallError("request_failed");
      } finally {
        if (activeKey !== undefined) active.delete(activeKey);
      }
      return budget.caller.aborted || controller.signal.aborted
        ? outcome("aborted")
        : endEarly(outcome("limit_reached", "", "turn_time"));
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

    async deleteChat(chat, signal) {
      try {
        const result = await call("DELETE", chatPath(chat), deletion, signal);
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
