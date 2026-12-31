import {
  type AgentTurnResult,
  agentLimits,
  definitionMismatchIssue,
} from "../../../packages/engine/src/agent/contract.ts";
import { ApiError } from "./api.ts";
import { photoMessages } from "./photo-api.ts";

export const turnTimeoutMs = agentLimits.turnMs + 15_000;
const extractionMessages: Record<string, string> = {
  ...photoMessages,
  vision_incomplete: "Couldn’t read the photo",
  receipt_too_long: "Receipt too long",
  receipt_unreadable: "Couldn’t read the receipt",
  extraction_unconvertible: "Couldn’t read the photo",
  grocery_line_locked: "That line is locked",
  grocery_batch_changed: "The batch changed. Try again",
};
export function photoFailure(error: unknown) {
  const code = error instanceof ApiError ? error.code : undefined;
  return (code && extractionMessages[code]) || "Couldn’t read the photo";
}

export type ChatEntry = {
  role: "user" | "assistant" | "note";
  text: string;
  /** The turn stopped at a limit, so the next entry may continue it. */
  limit?: boolean;
};

export type ChatLine = ChatEntry & { id: number };
export const continueText = "Continue";

const limitMessages = {
  turn_time: "Stopped at the time limit",
  model_calls: "Stopped at the model call limit",
  tool_calls: "Stopped at the tool call limit",
} as const;
const statusMessages = {
  no_agent_configured: "No agent is set up",
  agent_definition_mismatch: definitionMismatchIssue,
  agent_key_required: "Enter the key again in Settings",
  agent_rate_limited: "Agent is busy. Try again in a minute",
  agent_failed: "Agent failed. Try again",
  agent_incomplete: "Agent failed. Try again",
  agent_invalid_response: "Agent failed. Try again",
  aborted: "Stopped",
  batch_changed: "The batch changed. Send again",
} as const;
/** The entry that answers a finished turn. */
export function turnEntry(
  result: Pick<AgentTurnResult, "status" | "reply" | "limit">,
): ChatEntry {
  if (result.status === "ok") return { role: "assistant", text: result.reply };
  if (result.status === "limit_reached" && result.limit)
    return { role: "note", text: limitMessages[result.limit], limit: true };
  return {
    role: "note",
    text:
      result.status === "limit_reached"
        ? "Stopped at a limit"
        : statusMessages[result.status],
  };
}
