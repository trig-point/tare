import { z } from "zod";

/** One named value per limit: the turn loop and the route both read these. */
export const agentLimits = {
  turnMs: 75_000,
  modelCalls: 10,
  toolCalls: 60,
} as const;

export const agentLimitNames = [
  "turn_time",
  "model_calls",
  "tool_calls",
] as const;
export const agentStatuses = [
  "ok",
  "no_agent_configured",
  "limit_reached",
  "agent_failed",
  "agent_rate_limited",
  "agent_incomplete",
  "agent_invalid_response",
  "aborted",
] as const;

export const agentTurnRequest = z.strictObject({
  messages: z
    .array(
      z.strictObject({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(4000),
      }),
    )
    .min(1)
    .max(40)
    .refine((messages) => messages.at(-1)?.role === "user"),
});

export const agentTurnResult = z
  .strictObject({
    status: z.enum(agentStatuses),
    reply: z.string(),
    limit: z.enum(agentLimitNames).nullable(),
    progress: z.array(z.int().min(1).max(40)),
  })
  .refine(
    (result) =>
      (result.status === "ok") === (result.reply.trim() !== "") &&
      (result.status === "limit_reached") === (result.limit !== null),
  );
export type AgentTurnResult = z.output<typeof agentTurnResult>;
