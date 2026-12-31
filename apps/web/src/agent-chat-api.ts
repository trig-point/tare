import {
  type AgentTurnResult,
  agentLimits,
  agentRequestCaps,
  agentTurnResult,
  definitionMismatchIssue,
} from "../../../packages/engine/src/agent/contract.ts";
import { ApiError, request } from "./api.ts";
import type { GroceryBatch } from "./grocery-batch-api.ts";
import { photoMessages } from "./photo-api.ts";

export type ChatEntry = {
  role: "user" | "assistant" | "note";
  text: string;
  /** The turn stopped at a limit, so the next entry may continue it. */
  limit?: boolean;
};

export type ChatLine = ChatEntry & { id: number };
export type ChatState = {
  batchId: number | null;
  entries: ChatLine[];
  line: string;
  /** Unsent composer text. */
  draft: string;
};

export const continueText = "Continue";

/** A reply for a batch that is no longer shown is dropped, never added to the new batch's chat. */
export function addEntry(
  state: ChatState,
  batchId: number | null,
  entry: ChatLine,
) {
  return state.batchId === batchId
    ? { ...state, entries: [...state.entries, entry] }
    : state;
}

/** A transcript and a picked line belong to one batch; a different batch starts clean. */
export function showBatch(state: ChatState, batchId: number | null) {
  if (batchId === state.batchId) return state;
  return state.batchId === null
    ? { ...state, batchId }
    : { batchId, entries: [], line: "", draft: "" };
}
/** Above the route's own turn deadline, so the route reports its limit first. */
export const turnTimeoutMs = agentLimits.turnMs + 15_000;
const path = "/api/pantry/groceries/agent/turn";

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
const extractionMessages: Record<string, string> = {
  ...photoMessages,
  vision_incomplete: "Couldn’t read the photo",
  receipt_too_long: "Receipt too long",
  receipt_unreadable: "Couldn’t read the receipt",
  extraction_unconvertible: "Couldn’t read the photo",
  grocery_line_locked: "That line is locked",
  grocery_batch_changed: "The batch changed. Try again",
};

/** The newest messages the route accepts; the oldest turns drop first. */
export function turnHistory(entries: readonly ChatEntry[]) {
  return entries
    .filter(
      (entry): entry is ChatEntry & { role: "user" | "assistant" } =>
        entry.role !== "note",
    )
    .slice(-agentRequestCaps.messages)
    .map(({ role, text }) => ({
      role,
      content: text.slice(0, agentRequestCaps.characters),
    }));
}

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

export function photoFailure(error: unknown) {
  const code = error instanceof ApiError ? error.code : undefined;
  return (code && extractionMessages[code]) || "Couldn’t read the photo";
}

/** Runs one turn for the batch the panel shows. A refused turn still carries its status. */
export async function sendAgentTurn(
  batch: GroceryBatch | null,
  entries: readonly ChatEntry[],
  signal: AbortSignal = AbortSignal.timeout(turnTimeoutMs),
) {
  const response = await request(path, {
    method: "POST",
    signal,
    body: JSON.stringify({
      batch_id: batch?.id ?? null,
      messages: turnHistory(entries),
    }),
  });
  const parsed = agentTurnResult.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsed.success) throw new ApiError(response.status);
  return parsed.data;
}
