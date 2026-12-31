import { type ChatTurnInput, runChatTurn } from "./chat.ts";
import type { FoodTurnResult } from "./food-contract.ts";
import type { SentRow } from "./food-tools.ts";

export { readRows } from "./chat.ts";

export async function runFoodTurn(
  input: ChatTurnInput & { rows: readonly SentRow[] },
): Promise<FoodTurnResult> {
  const { status, reply, limit, rows } = await runChatTurn(input);
  return {
    status: status === "batch_changed" ? "agent_failed" : status,
    reply,
    limit,
    rows,
  };
}
