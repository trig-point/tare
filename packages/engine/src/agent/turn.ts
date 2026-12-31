import { type ChatTurnInput, runChatTurn } from "./chat.ts";
import type { AgentTurnResult } from "./contract.ts";

type AgentTurnInput = Omit<ChatTurnInput, "call" | "rows"> & {
  batchId: number | null;
  signal: AbortSignal;
};

export async function runAgentTurn(
  input: AgentTurnInput,
): Promise<AgentTurnResult> {
  const { status, reply, limit, progress, rows } = await runChatTurn({
    ...input,
    call: { signal: input.signal },
  });
  return {
    status,
    reply: rows.length
      ? [reply, "Use food chat for food entries."].filter(Boolean).join(" ")
      : reply,
    limit,
    progress,
  };
}
