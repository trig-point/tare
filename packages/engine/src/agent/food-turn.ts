import { type ChatTurnInput, runChatTurn } from "./chat.ts";
import type { FoodTurnResult } from "./food-contract.ts";
import type { SentRow } from "./food-tools.ts";

export { readRows } from "./chat.ts";

export async function runFoodTurn(
  input: ChatTurnInput & { rows: readonly SentRow[] },
): Promise<FoodTurnResult> {
  const { status, reply, limit, rows, groceryAdded } = await runChatTurn(input);
  return {
    status: status === "batch_changed" ? "agent_failed" : status,
    reply:
      status === "ok" && groceryAdded && !/\bgrocery\s+list\b/i.test(reply)
        ? [reply, "Grocery list updated."].filter(Boolean).join(" ")
        : reply,
    limit,
    rows,
  };
}
