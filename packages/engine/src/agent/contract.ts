import { z } from "zod";

/** One named value per limit: the turn loop and the route both read these. */
export const agentLimits = {
  turnMs: 75_000,
  modelCalls: 10,
  toolCalls: 60,
} as const;

export const harborwallDefinitionFile = "tare.harborwall.json";
export const definitionMismatchIssue = `Import ${harborwallDefinitionFile} in Harborwall.`;

export const agentLimitNames = [
  "turn_time",
  "model_calls",
  "tool_calls",
] as const;
export const agentStatuses = [
  "ok",
  "no_agent_configured",
  "agent_key_required",
  "agent_definition_mismatch",
  "limit_reached",
  "agent_failed",
  "agent_rate_limited",
  "agent_incomplete",
  "agent_invalid_response",
  "aborted",
  "batch_changed",
] as const;

export const agentRequestCaps = { messages: 40, characters: 4000 } as const;
/** Largest valid request body: UTF-8 worst case of 4 bytes per character plus JSON framing. */
export const agentRequestBytes =
  agentRequestCaps.messages * (agentRequestCaps.characters * 4 + 64) + 64;

export const agentTurnRequest = z.strictObject({
  /** The batch the panel shows; a turn for any other batch is refused. */
  batch_id: z.int().positive().nullable(),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(agentRequestCaps.characters),
      }),
    )
    .min(1)
    .max(agentRequestCaps.messages)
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
