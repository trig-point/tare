import type { Config } from "../config.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { agentCompletion } from "./client.ts";
import { agentLimits } from "./contract.ts";
import type {
  AgentDriver,
  AgentSettlement,
  AgentTurnOutcome,
  AgentTurnProgress,
} from "./driver.ts";
import { runAgentLoop } from "./loop.ts";

interface LocalTurn {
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
  config: Config,
  fetcher?: typeof fetch,
): AgentDriver | null {
  const model = config.agentModel;
  if (!model) return null;
  const unsafe = configuredEgressPredicate(config);
  const chats = new Map<string, LocalChat>();

  return {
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
      const existing = chat.turns.get(messageId);
      if (existing) {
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

    async test() {
      const result = await agentCompletion(
        model,
        { schemas: {}, parameters: {} },
        [{ role: "user", content: "Reply with OK." }],
        unsafe,
        new AbortController().signal,
        agentLimits.turnMs,
        fetcher,
      );
      if (result.status !== "ok") throw new Error(result.status);
      if (result.calls.length || !result.reply.trim())
        throw new Error("agent_invalid_response");
    },
  };
}
