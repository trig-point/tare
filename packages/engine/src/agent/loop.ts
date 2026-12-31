import type { AgentModel } from "../config.ts";
import { agentCompletion, assistantMessage, toolMessage } from "./client.ts";
import { agentLimits } from "./contract.ts";
import type { AgentTurnOutcome, AgentTurnRequest } from "./driver.ts";

export async function runAgentLoop(
  input: AgentTurnRequest & {
    model: AgentModel;
    unsafe: (text: string) => boolean;
    checkpoint: () => Promise<void>;
    fetcher?: typeof fetch;
  },
): Promise<AgentTurnOutcome> {
  const { tools, unsafe } = input;
  const { clock, caller, deadline, signal } = input.budget;
  const finish = (
    status: AgentTurnOutcome["status"],
    reply = "",
    limit: AgentTurnOutcome["limit"] = null,
  ): AgentTurnOutcome => ({ status, reply, limit });
  let acceptedReply: string | undefined;
  const stopped = () => {
    if (caller.aborted) return finish("aborted");
    if (acceptedReply !== undefined) return finish("ok", acceptedReply);
    return finish("limit_reached", "", "turn_time");
  };
  const conversation: unknown[] = [
    { role: "system", content: `${input.instructions} ${input.context}` },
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
      await input.checkpoint();
      if (signal.aborted) return stopped();
      const reply = result.reply.trim();
      if (result.calls.length === 0)
        return reply ? finish("ok", reply) : finish("agent_invalid_response");

      conversation.push(assistantMessage(result.reply, result.calls));
      let refused = false;
      for (const call of result.calls) {
        const {
          id,
          function: { name },
        } = call.wire;
        if (refused && acceptedReply === undefined) {
          conversation.push(toolMessage(id, { error: "not_run" }));
          continue;
        }
        if (signal.aborted) return stopped();
        if (toolCalls >= agentLimits.toolCalls)
          return acceptedReply === undefined
            ? finish("limit_reached", "", "tool_calls")
            : finish("ok", acceptedReply);
        if (deadline <= clock.now().getTime()) return stopped();
        toolCalls++;
        if (call.kind === "invalid") {
          refused ||= name === tools.skipAfterRefusal;
          conversation.push(toolMessage(id, { error: "invalid_arguments" }));
          continue;
        }
        const blocked = tools.check?.();
        if (blocked) return finish(blocked);
        const response = await tools.execute(name, call.input, {
          callId: `${modelCalls}:${id}`,
          reply,
          signal,
        });
        if (response.endTurn) acceptedReply = reply;
        refused ||= name === tools.skipAfterRefusal && !response.endTurn;
        conversation.push(toolMessage(id, response.output));
      }
      if (signal.aborted) return stopped();
      if (acceptedReply !== undefined) return finish("ok", acceptedReply);
    }
  } catch (error) {
    if (signal.aborted) return stopped();
    throw error;
  }
}
