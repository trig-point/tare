import { createHash } from "node:crypto";
import type { z } from "zod";
import type { Person } from "../auth/middleware.ts";
import type { AppOptions } from "../auth/routes.ts";
import { writeTransaction } from "../db.ts";
import { safeGrocyText } from "../grocy/config.ts";
import { localDay } from "../logging/day.ts";
import {
  type OperationDependencies,
  OperationError,
} from "../operations/registry.ts";
import { createChat } from "../queries/agent-chat/create-chat.ts";
import { finishToolCall } from "../queries/agent-chat/finish-tool-call.ts";
import { finishTurn } from "../queries/agent-chat/finish-turn.ts";
import { insertMessage } from "../queries/agent-chat/insert-message.ts";
import { insertToolCall } from "../queries/agent-chat/insert-tool-call.ts";
import { insertTurn } from "../queries/agent-chat/insert-turn.ts";
import { listMessages } from "../queries/agent-chat/list-messages.ts";
import { listUnfinishedTurns } from "../queries/agent-chat/list-unfinished-turns.ts";
import { markSettling } from "../queries/agent-chat/mark-settling.ts";
import { modelMessages } from "../queries/agent-chat/model-messages.ts";
import { selectChat } from "../queries/agent-chat/select-chat.ts";
import { selectClientTurn } from "../queries/agent-chat/select-client-turn.ts";
import { selectLatestTurn } from "../queries/agent-chat/select-latest-turn.ts";
import { selectToolCall } from "../queries/agent-chat/select-tool-call.ts";
import { setRemoteAddress } from "../queries/agent-chat/set-remote-address.ts";
import { updateChatProgress } from "../queries/agent-chat/update-chat-progress.ts";
import { updateTurnProgress } from "../queries/agent-chat/update-turn-progress.ts";
import {
  acknowledgeIntakes,
  cardWithIntakes,
  carriedRows,
  confirmCard,
  editCard,
  proposeCard,
  readCard,
} from "./chat-card.ts";
import { chatSnapshot, type chatStart } from "./chat-contract.ts";
import {
  activeTurn,
  type Chat,
  cleanAgentChats,
  currentChat,
  decodeProgress,
  decodeTurn,
  dropChatReference,
  removeChat,
  requireIdleChat,
  resetHistory,
} from "./chat-store.ts";
import { agentRequestCaps } from "./contract.ts";
import { AgentDefinitionMismatch, buildDefinition } from "./definition.ts";
import {
  type AgentDriver,
  type AgentMessage,
  type AgentProgress,
  type AgentToolSet,
  turnBudget,
} from "./driver.ts";
import { type FoodTurnResult, foodTurnResult } from "./food-contract.ts";
import type { SentRow } from "./food-tools.ts";
import {
  createHarborwallDriver,
  HarborwallStartUnavailable,
} from "./harborwall-driver.ts";
import { createAgentDriver } from "./own-key-driver.ts";
import {
  agentEgress,
  agentUnavailable,
  drainChatDeletions,
  resolveAgentSettings,
  retryChatDeletions,
  savedHarborwall,
} from "./settings.ts";

type Deps = Pick<
  AppOptions,
  "database" | "clock" | "config" | "harborwallAvailable"
>;
type Selection =
  | {
      kind: "available";
      definition: string;
      driver: AgentDriver;
      address?: string;
    }
  | { kind: "unavailable"; status: string };
export type ResolveChatDriver = (userId: number) => Selection;
type Work = (
  driver: AgentDriver,
  messages: AgentMessage[],
  signal: AbortSignal,
  rows: readonly SentRow[],
) => Promise<FoodTurnResult>;
type Active = { controller: AbortController; task: Promise<void> };
type UnfinishedTurn = ReturnType<typeof listUnfinishedTurns>[number];
type TurnKey = Pick<
  UnfinishedTurn,
  "id" | "chat_id" | "user_id" | "history" | "card_revision"
>;

const sourceHash = buildDefinition().sourceHash;

function selectDriver(deps: Deps, userId: number): Selection {
  const { model, view } = resolveAgentSettings(deps, userId);
  const remote = savedHarborwall(deps, userId);
  if (remote) {
    return {
      kind: "available",
      address: remote.address,
      driver: createHarborwallDriver(remote),
      definition: JSON.stringify(["harborwall", sourceHash, remote.address]),
    };
  }
  if (!model) return { kind: "unavailable", status: agentUnavailable(view) };
  const driver = createAgentDriver(model, agentEgress(deps.config, model));
  const definition = createHash("sha256")
    .update(
      JSON.stringify([
        "own-key",
        sourceHash,
        view.source,
        model.baseURL,
        model.model,
        model.reasoningEffort,
      ]),
    )
    .digest("hex");
  return { kind: "available", definition, driver };
}

const settlementMs = 3_000;
const outcome = (
  status: FoodTurnResult["status"],
  limit: FoodTurnResult["limit"] = null,
): FoodTurnResult => ({ status, reply: "", limit, rows: [] });

async function bounded<Result>(
  signal: AbortSignal,
  work: () => Promise<Result>,
) {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work(), promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createAgentTurnRunner(
  deps: OperationDependencies,
  resolveDriver: ResolveChatDriver = (userId) => selectDriver(deps, userId),
) {
  const { database: db, clock } = deps;
  const now = () => clock.now().toISOString();
  const day = (person: Person) =>
    localDay(now(), person.timezone, person.day_start_hour);
  function metadata(person: Person, selected: Selection, chat?: Chat) {
    return {
      local_day: day(person),
      definition:
        selected.kind === "available"
          ? selected.definition
          : (chat?.definition ?? null),
      history:
        selected.kind === "available"
          ? selected.driver.history
          : (chat?.history ?? "local"),
    };
  }
  const active = new Map<number, Active>();
  const shutdown = new AbortController();
  const drain = (person: number) =>
    drainChatDeletions(deps, person).catch(() => {});

  function track(id: number, execute: (signal: AbortSignal) => Promise<void>) {
    const controller = new AbortController();
    const task = Promise.resolve()
      .then(() => execute(controller.signal))
      .catch(() => {
        const message = safeGrocyText(
          "agent_chat_turn_failed",
          deps.config.grocy?.apiKey,
        );
        if (message) console.error(message);
      })
      .finally(() => active.delete(id));
    active.set(id, { controller, task });
  }

  function finish(
    turn: TurnKey,
    result: FoodTurnResult,
    progress: AgentProgress | undefined,
    lost: boolean,
  ) {
    const { id, chat_id, user_id } = turn;
    const dropped = writeTransaction(db, () => {
      if (!finishTurn(db, { result: JSON.stringify(result) }, { id }).changes)
        throw new Error("Chat turn no longer active");
      const chat = currentChat(db, user_id, chat_id);
      const replaced =
        turn.history === "remote" &&
        progress &&
        chat.progress &&
        decodeProgress(chat.progress)?.chat !== progress.chat;
      if (replaced) {
        if (lost) dropChatReference(db, chat.id);
        else resetHistory(db, chat, now());
        setRemoteAddress(db, { address: chat.remote_address }, { id: chat.id });
      }
      if (chat.card_revision === turn.card_revision && result.rows.length > 0)
        proposeCard(db, chat, result.rows);
      if (result.reply)
        insertMessage(db, {
          chat_id,
          role: "assistant",
          content: result.reply,
          created_at: now(),
        });
      if (progress)
        updateChatProgress(
          db,
          { progress: JSON.stringify(progress) },
          { id: chat_id },
        );
      if (lost && turn.history === "remote") resetHistory(db, chat, now());
      else if (lost) dropChatReference(db, chat_id);
      return replaced || (lost && turn.history === "remote");
    });
    if (dropped) void drain(user_id);
  }

  async function settle(
    turn: TurnKey,
    driver: AgentDriver | null,
    fallback: FoodTurnResult,
    mode: "stop" | "recover" | "keep_result",
    progress?: AgentProgress,
    previous?: AgentProgress,
  ) {
    if (mode !== "recover") markSettling(db, { id: turn.id });
    const resume = progress;
    const deadline = AbortSignal.any([
      AbortSignal.timeout(settlementMs),
      shutdown.signal,
    ]);
    let result = fallback;
    let confirmed: AgentProgress | undefined;
    if (driver && resume) {
      try {
        if (
          (mode === "stop" || shutdown.signal.aborted) &&
          progress?.kind === "turn"
        ) {
          const stopping = driver.stop(progress).catch(() => {});
          await bounded(deadline, () => stopping);
        }
        let status = await bounded(deadline, () => driver.settle(resume));
        if (status.kind === "active") {
          const target = status.progress;
          await bounded(deadline, () => driver.stop(target));
          status = await bounded(deadline, () => driver.settle(target));
        }
        if (
          status.kind === "finished" &&
          progress?.kind === "turn" &&
          progress.chat === status.progress.chat &&
          progress.turn === status.progress.turn
        ) {
          confirmed = status.progress;
          const recovered = foodTurnResult.safeParse({
            ...status.outcome,
            rows: [],
          });
          if (recovered.success && mode === "recover") {
            const { model } = resolveAgentSettings(deps, turn.user_id);
            result = agentEgress(
              deps.config,
              model,
            )(JSON.stringify(recovered.data))
              ? outcome("agent_failed")
              : recovered.data;
          }
        }
      } catch {
        // An unconfirmed turn cannot share a driver conversation with the next one.
      }
    }
    const lost = Boolean(resume && (!confirmed || turn.history === "local"));
    finish(turn, result, confirmed ?? resume ?? previous, lost);
  }

  function toolsFor(
    id: number,
    tools: AgentToolSet,
    signal: AbortSignal,
  ): AgentToolSet {
    return {
      ...tools,
      async execute(name, input, context) {
        signal.throwIfAborted();
        const keys = { turn_id: id, call_id: context.callId };
        if (!insertToolCall(db, keys).changes) {
          const saved = selectToolCall(db, keys)?.result;
          if (saved == null) throw new Error("Tool call already started");
          return JSON.parse(saved);
        }
        const result = await tools.execute(name, input, context);
        signal.throwIfAborted();
        finishToolCall(db, { result: JSON.stringify(result) }, keys);
        return result;
      },
    };
  }

  function snapshot(chat: Chat, person: Person, after: number) {
    const turn = selectLatestTurn(db, { chat_id: chat.id });
    const card = cardWithIntakes(db, chat);
    return chatSnapshot.parse({
      chat_id: chat.id,
      history_from: chat.history_from,
      messages: listMessages(db, { chat_id: chat.id, after_id: after }),
      turn: turn ? decodeTurn(turn) : null,
      card_revision: chat.card_revision,
      card: card && { ...card, read_only: card.local_day !== day(person) },
    });
  }

  function refresh(chat: Chat, person: Person, selected: Selection) {
    const next = metadata(person, selected, chat);
    const newDay = chat.local_day !== next.local_day;
    return (newDay ||
      chat.definition !== next.definition ||
      chat.history !== next.history) &&
      !activeTurn(db, chat.id)
      ? resetHistory(
          db,
          chat,
          now(),
          next,
          newDay &&
            chat.definition !== null &&
            readCard(chat)?.local_day === chat.local_day
            ? "always"
            : "when_history",
        )
      : chat;
  }

  function recoverTurn(turn: UnfinishedTurn, selected: Selection) {
    if (active.has(turn.id) || shutdown.signal.aborted) return;
    const driver =
      selected.kind === "available" &&
      selected.definition === turn.definition &&
      selected.driver.history === turn.history
        ? selected.driver
        : null;
    markSettling(db, { id: turn.id });
    track(turn.id, () =>
      settle(
        turn,
        driver,
        outcome("agent_incomplete"),
        "recover",
        decodeProgress(turn.progress),
        decodeProgress(turn.chat_progress),
      ),
    );
  }

  function recoverChat(chat: Chat, selected: Selection) {
    const turn = activeTurn(db, chat.id);
    if (turn)
      recoverTurn(
        {
          id: turn.id,
          chat_id: chat.id,
          user_id: chat.user_id,
          definition: chat.definition,
          history: chat.history,
          progress: turn.progress,
          chat_progress: chat.progress,
          card_revision: turn.card_revision,
        },
        selected,
      );
  }

  return {
    read(person: Person, after: number) {
      const selected = resolveDriver(person.id);
      const { result, dropped } = writeTransaction(db, () => {
        const existing = selectChat(db, { user_id: person.id });
        const chat = existing
          ? refresh(existing, person, selected)
          : createChat(db, {
              user_id: person.id,
              ...metadata(person, selected),
            });
        if (!chat) throw new Error("Chat creation failed");
        recoverChat(chat, selected);
        return {
          result: snapshot(chat, person, after),
          dropped: existing?.remote_address && !chat.remote_address,
        };
      });
      if (dropped) void drain(person.id);
      return result;
    },
    editCard(person: Person, input: Parameters<typeof editCard>[2]) {
      const chat = editCard(deps, person, input);
      return snapshot(chat, person, 0);
    },
    confirmCard(person: Person, input: Parameters<typeof confirmCard>[2]) {
      const chat = confirmCard(deps, person, input);
      void drain(person.id);
      return snapshot(chat, person, 0);
    },
    start(person: Person, input: z.output<typeof chatStart>, work: Work) {
      if (shutdown.signal.aborted)
        throw new OperationError(503, "agent_unavailable");
      const selected = resolveDriver(person.id);
      recoverChat(currentChat(db, person.id, input.chat_id), selected);
      const claim = writeTransaction(db, () => {
        const chat = currentChat(db, person.id, input.chat_id);
        const same = selectClientTurn(db, input);
        if (same) {
          if (same.content !== input.text)
            throw new OperationError(409, "message_conflict");
          return { turn: decodeTurn(same) };
        }
        requireIdleChat(db, chat.id);
        if (selected.kind === "unavailable")
          throw new OperationError(503, selected.status);
        const current = acknowledgeIntakes(
          db,
          refresh(chat, person, selected),
          now(),
        );
        if (selected.address)
          setRemoteAddress(db, { address: selected.address }, { id: chat.id });
        const message = insertMessage(db, {
          chat_id: chat.id,
          role: "user",
          content: input.text,
          created_at: now(),
        });
        if (!message) throw new Error("Chat message insert failed");
        const turn = insertTurn(db, {
          id: message.id,
          chat_id: chat.id,
          client_message_id: input.client_message_id,
          card_revision: current.card_revision,
        });
        if (!turn) throw new Error("Chat turn insert failed");
        const messages = modelMessages(db, {
          chat_id: chat.id,
          history_from: current.history_from,
          message_limit: agentRequestCaps.messages,
        }).reverse() as AgentMessage[];
        const { id } = turn;
        const resume = decodeProgress(current.progress);
        return {
          turn: decodeTurn(turn),
          run: {
            selected,
            id,
            messages,
            resume,
            current,
            rows: carriedRows(db, current),
          },
        };
      });
      if (claim.run) {
        void drain(person.id);
        const { selected, id, messages, resume, current, rows } = claim.run;
        track(id, async (signal) => {
          const budget = turnBudget(clock, signal);
          let progress: AgentProgress | undefined;
          const driver: AgentDriver = {
            ...selected.driver,
            runTurn(request) {
              return selected.driver.runTurn(
                {
                  ...request,
                  budget,
                  resume,
                  messageId: input.client_message_id,
                  tools: toolsFor(id, request.tools, budget.signal),
                },
                (next) => {
                  budget.signal.throwIfAborted();
                  updateTurnProgress(
                    db,
                    { progress: JSON.stringify(next) },
                    { id },
                  );
                  progress = next;
                },
              );
            },
          };
          const turn = {
            id,
            chat_id: input.chat_id,
            user_id: person.id,
            history: selected.driver.history,
            card_revision: current.card_revision,
          };
          function canFinishAfterAbort() {
            if (!budget.signal.aborted) return false;
            if (signal.aborted)
              return Boolean(selected.address) && progress?.kind === "chat";
            return (
              selected.address ||
              (progress?.kind === "turn" && progress.endTurnAccepted)
            );
          }

          let result: FoodTurnResult;
          try {
            budget.signal.throwIfAborted();
            const running = work(driver, messages, budget.signal, rows);
            const completed = await bounded(budget.signal, () => running).catch(
              (error) => {
                if (!canFinishAfterAbort()) throw error;
                const deadline = AbortSignal.timeout(settlementMs);
                const finishSignal = signal.aborted
                  ? deadline
                  : AbortSignal.any([signal, deadline]);
                return bounded(finishSignal, () => running);
              },
            );
            result = foodTurnResult.parse(completed);
          } catch (error) {
            if (
              error instanceof HarborwallStartUnavailable ||
              error instanceof AgentDefinitionMismatch
            ) {
              const failure = outcome(
                error instanceof AgentDefinitionMismatch
                  ? "agent_definition_mismatch"
                  : error.status,
              );
              if (
                progress?.kind === "turn" ||
                (error instanceof AgentDefinitionMismatch &&
                  error.submitUncertain)
              )
                await settle(
                  turn,
                  selected.driver,
                  failure,
                  "keep_result",
                  progress,
                  resume,
                );
              else finish(turn, failure, progress, false);
              return;
            }
            const stopped = budget.signal.aborted;
            const failure = signal.aborted
              ? outcome("aborted")
              : stopped
                ? outcome("limit_reached", "turn_time")
                : outcome("agent_failed");
            await settle(
              turn,
              selected.driver,
              failure,
              stopped ? "stop" : "keep_result",
              progress,
              resume,
            );
            return;
          }
          if (
            (turn.history === "remote" && result.status !== "ok") ||
            result.status === "agent_failed" ||
            result.status === "agent_incomplete" ||
            result.status === "aborted"
          )
            await settle(
              turn,
              selected.driver,
              result,
              result.status === "aborted" ? "stop" : "keep_result",
              progress,
              resume,
            );
          else
            finish(
              turn,
              result,
              progress ?? resume,
              turn.history === "local" && result.status !== "ok",
            );
        });
      }
      return claim.turn;
    },
    stop(person: Person, chatId: number, turnId: number) {
      currentChat(db, person.id, chatId);
      if (activeTurn(db, chatId)?.id !== turnId) return;
      const run = active.get(turnId);
      if (!run) throw new OperationError(503, "agent_unavailable");
      run.controller.abort();
    },
    async reset(person: Person, id: number, remove: boolean) {
      writeTransaction(db, () => {
        const chat = currentChat(db, person.id, id);
        requireIdleChat(db, id);
        if (remove) removeChat(db, id);
        else
          resetHistory(
            db,
            chat,
            now(),
            metadata(person, resolveDriver(person.id), chat),
          );
      });
      await drain(person.id);
    },
    recover() {
      void retryChatDeletions(deps).catch(() => {});
      for (const turn of listUnfinishedTurns(db))
        recoverTurn(turn, resolveDriver(turn.user_id));
    },
    async cleanup() {
      const result = cleanAgentChats(db, clock.now());
      await retryChatDeletions(deps);
      return result;
    },
    async shutdown() {
      shutdown.abort();
      for (const turn of active.values()) turn.controller.abort();
      await Promise.all([...active.values()].map(({ task }) => task));
    },
  };
}

export type AgentTurnRunner = ReturnType<typeof createAgentTurnRunner>;
