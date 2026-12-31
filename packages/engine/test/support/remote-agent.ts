import assert from "node:assert/strict";
import type {
  AgentDriver,
  AgentTurnOutcome,
  AgentTurnProgress,
} from "../../src/agent/driver.ts";

type RemoteTurn = {
  progress: AgentTurnProgress;
  openEvent: number;
  controller: AbortController;
  polling: boolean;
  state: { kind: "open" } | { kind: "finished"; outcome: AgentTurnOutcome };
};

interface RemoteChat {
  event: number;
  history: string[];
  turns: Map<string, RemoteTurn>;
  latest?: RemoteTurn;
}

const outcome = (status: AgentTurnOutcome["status"]): AgentTurnOutcome => ({
  status,
  reply: "",
  limit: null,
});

export function fakeRemoteDriver() {
  const chats = new Map<string, RemoteChat>();
  const contexts: string[] = [];
  const accepted: object[] = [];
  const faults = { loseStart: false, loseResult: false, expireCall: false };
  const driver: AgentDriver = {
    history: "remote",
    async runTurn(request, save) {
      if (Buffer.byteLength(request.context) > 32 * 1024)
        return outcome("agent_failed");
      const chatRef =
        request.resume?.chat ?? `remote-chat-${request.messageId}`;
      let chat = chats.get(chatRef);
      if (!chat) {
        chat = { event: 0, history: [], turns: new Map() };
        chats.set(chatRef, chat);
        await save({ kind: "chat", chat: chatRef, event: 0 });
      }
      let turn = chat.turns.get(request.messageId);
      if (!turn) {
        if (chat.latest?.state.kind === "open") return outcome("agent_failed");
        const last = request.messages.at(-1);
        assert.equal(last?.role, "user");
        chat.history.push(last.content);
        contexts.push(request.context);
        const progress: AgentTurnProgress = {
          kind: "turn",
          chat: chatRef,
          turn: `remote-turn-${request.messageId}`,
          event: chat.event,
        };
        turn = {
          progress,
          openEvent: ++chat.event,
          controller: new AbortController(),
          polling: false,
          state: { kind: "open" },
        };
        chat.latest = turn;
        chat.turns.set(request.messageId, turn);
        if (faults.loseStart) {
          faults.loseStart = false;
          throw new Error("start reply lost");
        }
      }
      if (turn.polling) return outcome("agent_failed");
      turn.polling = true;
      const signal = AbortSignal.any([
        request.budget.signal,
        turn.controller.signal,
      ]);
      const finish = (result: AgentTurnOutcome) => {
        if (!turn || !chat) throw new Error("missing turn");
        turn.progress = { ...turn.progress, event: ++chat.event };
        turn.state = { kind: "finished", outcome: result };
      };
      try {
        await save(turn.progress);
        let cursor = request.resume?.event ?? 0;
        let answer: AgentTurnOutcome | undefined;
        for (const event of [turn.openEvent, turn.openEvent]) {
          if (event <= cursor || turn.state.kind !== "open") continue;
          turn.progress = { ...turn.progress, event };
          await save(turn.progress);
          cursor = event;
          signal.throwIfAborted();
          const blocked = request.tools.check?.();
          if (blocked) {
            answer = outcome(blocked);
            continue;
          }
          const result = await request.tools.execute(
            "example",
            { value: "fixture" },
            { callId: `${turn.progress.turn}:${event}`, reply: "", signal },
          );
          signal.throwIfAborted();
          if (!faults.expireCall) accepted.push(result.output);
          answer = faults.expireCall
            ? outcome("agent_failed")
            : { ...outcome("ok"), reply: result.endTurn ? "" : "Updated" };
        }
        if (answer) finish(answer);
        if (faults.loseResult) {
          faults.loseResult = false;
          throw new Error("tool reply lost");
        }
        if (turn.state.kind !== "finished") throw new Error("open tool call");
      } catch (error) {
        if (!signal.aborted) throw error;
        finish(outcome("aborted"));
      } finally {
        turn.polling = false;
      }
      await save(turn.progress);
      assert.equal(turn.state.kind, "finished");
      return turn.state.outcome;
    },

    async settle(progress) {
      const turn = chats.get(progress.chat)?.latest;
      if (!turn) return { kind: "missing" };
      return turn.state.kind === "finished"
        ? {
            kind: "finished",
            progress: turn.progress,
            outcome: turn.state.outcome,
          }
        : { kind: "active", progress: turn.progress };
    },

    async stop(progress) {
      const turn = chats.get(progress.chat)?.latest;
      if (turn?.progress.turn === progress.turn) turn.controller.abort();
    },

    async deleteChat(chat) {
      chats.get(chat)?.latest?.controller.abort();
      chats.delete(chat);
    },

    async test() {
      if (faults.loseStart) throw new Error("remote unavailable");
    },
  };
  return {
    driver,
    accepted,
    contexts,
    faults,
    history: (chat: string) => chats.get(chat)?.history,
  };
}
