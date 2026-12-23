import type { Config } from "../config.ts";
import type { Clock } from "../logging/intake.ts";
import {
  type AgentToolSchemas,
  agentCompletion,
  assistantMessage,
  toolMessage,
} from "./client.ts";
import { type AgentTurnResult, agentLimits } from "./contract.ts";

export type AgentLoopStatus = AgentTurnResult["status"];
export interface AgentLoopResult {
  status: AgentLoopStatus;
  reply: string;
  limit: AgentTurnResult["limit"];
}
export interface AgentToolSet extends AgentToolSchemas {
  instructions: string;
  execute(name: string, input: unknown): Promise<object>;
  /** Runs before each tool; a status ends the turn without running it. */
  check?(): AgentLoopStatus | null;
  /** Ends the turn at its first call, unless it returns an error for the model to correct. */
  terminal?: {
    name: string;
    run(input: unknown, reply: string): object | null;
  };
}

/** The deadline starts here, so work done before the first model call counts against it. */
export function turnBudget(clock: Clock, caller: AbortSignal) {
  return {
    clock,
    caller,
    deadline: clock.now().getTime() + agentLimits.turnMs,
    signal: AbortSignal.any([caller, AbortSignal.timeout(agentLimits.turnMs)]),
  };
}

export async function runAgentLoop(input: {
  model: NonNullable<Config["agentModel"]>;
  tools: AgentToolSet;
  messages: readonly unknown[];
  unsafe: (text: string) => boolean;
  budget: ReturnType<typeof turnBudget>;
  fetcher?: typeof fetch;
}): Promise<AgentLoopResult> {
  const { tools, unsafe } = input;
  const { clock, caller, deadline, signal } = input.budget;
  const finish = (
    status: AgentLoopStatus,
    reply = "",
    limit: AgentLoopResult["limit"] = null,
  ): AgentLoopResult => ({ status, reply, limit });
  const stopped = () =>
    caller.aborted
      ? finish("aborted")
      : finish("limit_reached", "", "turn_time");
  const conversation: unknown[] = [
    { role: "system", content: tools.instructions },
    ...input.messages,
  ];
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
        input.model,
        tools,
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
      let refused = false;
      for (const { wire, input: toolInput } of result.calls) {
        if (refused) {
          conversation.push(toolMessage(wire.id, { error: "not_run" }));
          continue;
        }
        if (signal.aborted) return stopped();
        if (toolCalls >= agentLimits.toolCalls)
          return finish("limit_reached", "", "tool_calls");
        if (deadline <= clock.now().getTime())
          return finish("limit_reached", "", "turn_time");
        const blocked = tools.check?.();
        if (blocked) return finish(blocked);
        toolCalls++;
        const { name } = wire.function;
        if (name === tools.terminal?.name) {
          const error = tools.terminal.run(toolInput, result.reply);
          if (!error) return finish("ok", result.reply.trim());
          refused = true;
          conversation.push(toolMessage(wire.id, error));
          continue;
        }
        conversation.push(
          toolMessage(wire.id, await tools.execute(name, toolInput)),
        );
      }
    }
  } catch (error) {
    if (signal.aborted) return stopped();
    throw error;
  }
}
