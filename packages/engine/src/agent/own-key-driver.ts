import { z } from "zod";
import type { AgentModel } from "../config.ts";
import { readVendorJson } from "../sources/vendor-request.ts";
import { agentCompletion, modelCallTimeoutMs } from "./client.ts";
import type {
  AgentDriver,
  AgentSettlement,
  AgentTurnOutcome,
  AgentTurnProgress,
} from "./driver.ts";
import { runAgentLoop } from "./loop.ts";
import type { agentSettingsTestResult } from "./settings-contract.ts";

const schemas = { connection_check: z.strictObject({}) };
const tools = { schemas, parameters: schemas };
const providerError = z.object({
  error: z.object({ code: z.unknown(), message: z.string().optional() }),
});
type TestFailure = Exclude<
  z.infer<typeof agentSettingsTestResult>["status"],
  "ok"
>;

export class OwnKeyTestError extends Error {
  readonly status: TestFailure;
  constructor(status: TestFailure) {
    super(status);
    this.status = status;
  }
}

interface LocalTurn {
  payload: string;
  controller: AbortController;
  state: AgentSettlement;
  task: Promise<AgentTurnOutcome>;
}

interface LocalChat {
  event: number;
  latest: string;
  turns: Map<string, LocalTurn>;
}

const failed: AgentTurnOutcome = {
  status: "agent_failed",
  reply: "",
  limit: null,
};

export function createAgentDriver(
  model: AgentModel,
  unsafe: (text: string) => boolean,
  fetcher?: typeof fetch,
): AgentDriver {
  const chats = new Map<string, LocalChat>();

  return {
    history: "local",
    async runTurn(request, save) {
      const { resume, messageId } = request;
      const chatRef = resume?.chat ?? messageId;
      let chat = chats.get(chatRef);
      if (!chat) {
        if (resume?.kind === "turn" && resume.turn === messageId) return failed;
        chat = {
          event: resume?.event ?? 0,
          latest: messageId,
          turns: new Map(),
        };
        chats.set(chatRef, chat);
      }
      const payload = JSON.stringify([
        request.messages,
        request.context,
        request.instructions,
      ]);
      const existing = chat.turns.get(messageId);
      if (existing) {
        if (existing.payload !== payload)
          throw new Error("idempotency_conflict");
        const outcome = await existing.task;
        if (existing.state.kind === "finished")
          await save(existing.state.progress);
        return outcome;
      }
      if (chat.turns.get(chat.latest)?.state.kind === "active") return failed;

      chat.latest = messageId;
      const activeChat = chat;
      const controller = new AbortController();
      const budget = {
        ...request.budget,
        caller: AbortSignal.any([request.budget.caller, controller.signal]),
        signal: AbortSignal.any([request.budget.signal, controller.signal]),
      };
      let progress: AgentTurnProgress = {
        kind: "turn",
        chat: chatRef,
        turn: messageId,
        event: chat.event,
      };
      const turn: LocalTurn = {
        payload,
        controller,
        state: { kind: "active", progress },
        task: Promise.resolve().then(async () => {
          try {
            await save(progress);
            const outcome = await runAgentLoop({
              ...request,
              budget,
              model,
              unsafe,
              fetcher,
              checkpoint: async () => {
                progress = { ...progress, event: ++activeChat.event };
                turn.state = { kind: "active", progress };
                await save(progress);
              },
            });
            turn.state = { kind: "finished", progress, outcome };
            return outcome;
          } catch (error) {
            turn.state = { kind: "unknown" };
            throw error;
          }
        }),
      };
      chat.turns.set(messageId, turn);
      return turn.task;
    },

    async settle(progress) {
      const chat = chats.get(progress.chat);
      return chat?.turns.get(chat.latest)?.state ?? { kind: "missing" };
    },

    async stop(progress) {
      const turn = chats.get(progress.chat)?.turns.get(progress.turn);
      if (turn?.state.kind === "active") turn.controller.abort();
    },

    async deleteChat(chat) {
      const entry = chats.get(chat);
      if (entry) entry.turns.get(entry.latest)?.controller.abort();
      chats.delete(chat);
    },

    async test(signal = new AbortController().signal) {
      let status: TestFailure = "test_failed";
      const result = await agentCompletion(
        model,
        tools,
        [
          {
            role: "user",
            content: "Call connection_check to verify this connection.",
          },
        ],
        unsafe,
        signal,
        modelCallTimeoutMs,
        async (url, init) => {
          let response: Response;
          try {
            response = await (fetcher ?? fetch)(url, init);
          } catch (error) {
            if (
              !init?.signal?.aborted &&
              !(error instanceof Error && error.name === "TimeoutError")
            )
              status = "unreachable";
            throw error;
          }
          if (response.status === 401 || response.status === 403)
            status = "bad_key";
          if (response.status === 400 || response.status === 404) {
            const raw = await readVendorJson(
              response,
              init?.signal ?? undefined,
            ).catch(() => null);
            for (const entry of Array.isArray(raw) ? raw : [raw]) {
              const error = providerError.safeParse(entry).data?.error;
              if (
                response.status === 400 &&
                /\bapi[\s_-]+key\b/i.test(error?.message ?? "")
              ) {
                status = "bad_key";
                break;
              }
              if (error?.code === "model_not_found") status = "unknown_model";
            }
          }
          return response;
        },
      );
      if (result.status !== "ok" || result.calls.length === 0)
        throw new OwnKeyTestError(status);
    },
  };
}
