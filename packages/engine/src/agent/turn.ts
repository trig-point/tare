import { readGroceryBatch } from "../grocery/batch-store.ts";
import type { GrocyConfig } from "../grocy/config.ts";
import type { createGroceryClient } from "../grocy/grocery.ts";
import type {
  OperationDependencies,
  OperationIdentity,
} from "../operations/registry.ts";
import { configuredEgressPredicate } from "../pantry/egress.ts";
import { budgetAdapters } from "./budget.ts";
import type { AgentMessage } from "./client.ts";
import { agentCompletion, assistantMessage, toolMessage } from "./client.ts";
import { type AgentTurnResult, agentLimits } from "./contract.ts";
import { runTool, type ToolContext } from "./tools.ts";

const instructions =
  "You fill in a grocery batch. Use the tools on the numbered lines; never invent nutrition, ids or barcodes. Answer in one or two short sentences.";

export interface AgentTurnInput {
  deps: OperationDependencies;
  identity: OperationIdentity;
  owner: { userId: number; config: GrocyConfig };
  grocery: ReturnType<typeof createGroceryClient>;
  /** The batch the caller was shown; null when it saw none. */
  batchId: number | null;
  messages: readonly AgentMessage[];
  signal: AbortSignal;
  fetcher?: typeof fetch;
}

/** Runs one bounded turn. Every write is already stored, so the next turn resumes from the batch. */
export async function runAgentTurn(
  input: AgentTurnInput,
): Promise<AgentTurnResult> {
  const { deps, signal: callerSignal } = input;
  const { config, clock } = deps;
  const progress = new Set<number>();
  const finish = (
    status: AgentTurnResult["status"],
    reply = "",
    limit: AgentTurnResult["limit"] = null,
  ): AgentTurnResult => ({
    status,
    reply,
    limit,
    progress: [...progress].sort((left, right) => left - right),
  });
  const { agentModel } = config;
  if (!agentModel) return finish("no_agent_configured");

  const deadline = clock.now().getTime() + agentLimits.turnMs;
  const timeout = AbortSignal.timeout(agentLimits.turnMs);
  const signal = AbortSignal.any([callerSignal, timeout]);
  const unsafe = configuredEgressPredicate(config);
  const context: ToolContext = {
    deps: deps.lookup ? { ...deps, lookup: budgetAdapters(deps.lookup) } : deps,
    identity: input.identity,
    owner: input.owner,
    grocery: input.grocery,
    call: { signal, vendorCalls: {}, unsafeEgress: unsafe },
    progress,
  };
  const readBatch = () =>
    readGroceryBatch(deps.database, {
      ...input.owner,
      clock,
      timezone: config.timezone,
    }).batch;
  const batch = readBatch();
  if ((batch?.id ?? null) !== input.batchId) return finish("batch_changed");
  const lines = (batch?.lines ?? []).map(({ number, draft, lifecycle }) => ({
    line: number,
    name: draft.name ?? null,
    state: lifecycle,
  }));
  const conversation: unknown[] = [
    {
      role: "system",
      content: `${instructions} Lines: ${JSON.stringify(lines)}`,
    },
    ...input.messages,
  ];
  const stopped = () =>
    callerSignal.aborted
      ? finish("aborted")
      : finish("limit_reached", "", "turn_time");
  let modelCalls = 0;
  let toolCalls = 0;
  try {
    while (true) {
      if (signal.aborted) return stopped();
      const remaining = deadline - clock.now().getTime();
      if (remaining <= 0) return finish("limit_reached", "", "turn_time");
      if (modelCalls >= agentLimits.modelCalls)
        return finish("limit_reached", "", "model_calls");
      modelCalls++;
      const result = await agentCompletion(
        agentModel,
        conversation,
        unsafe,
        signal,
        remaining,
        input.fetcher,
      );
      if (signal.aborted) return stopped();
      if (result.status !== "ok") return finish(result.status);
      if (result.calls.length === 0) {
        const reply = result.reply.trim();
        return reply ? finish("ok", reply) : finish("agent_invalid_response");
      }
      conversation.push(assistantMessage(result.reply, result.calls));
      for (const { wire, input: toolInput } of result.calls) {
        if (signal.aborted) return stopped();
        if (toolCalls >= agentLimits.toolCalls)
          return finish("limit_reached", "", "tool_calls");
        if (deadline <= clock.now().getTime())
          return finish("limit_reached", "", "turn_time");
        // Same tick as the tool's own read, so another tab cannot swap the batch between them.
        if ((readBatch()?.id ?? null) !== input.batchId)
          return finish("batch_changed");
        toolCalls++;
        conversation.push(
          toolMessage(
            wire.id,
            await runTool(context, wire.function.name, toolInput),
          ),
        );
      }
    }
  } catch (error) {
    if (signal.aborted) return stopped();
    throw error;
  }
}
