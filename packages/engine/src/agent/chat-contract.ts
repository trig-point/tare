import { z } from "zod";
import { agentRequestCaps } from "./contract.ts";
import { foodRowsRequest, foodTurnResult } from "./food-contract.ts";

export const agentChatPath = "/api/agent/chat";
const chatId = z.int().positive();
export const chatTarget = z.strictObject({ chat_id: chatId });
export const chatStop = chatTarget.extend({ turn_id: chatId });
export const chatStart = chatTarget.extend({
  client_message_id: z.uuid(),
  text: z
    .string()
    .max(agentRequestCaps.characters)
    .refine((value) => value.trim().length > 0),
  rows: foodRowsRequest.shape.rows,
});
export const chatMessage = z.object({
  id: chatId,
  role: z.enum(["user", "assistant", "divider"]),
  content: z.string(),
});
export const chatTurn = z.discriminatedUnion("state", [
  z.object({
    id: chatId,
    state: z.enum(["running", "settling"]),
    result: z.null(),
  }),
  z.object({
    id: chatId,
    state: z.literal("finished"),
    result: foodTurnResult,
  }),
]);
export const chatSnapshot = z.object({
  chat_id: chatId,
  history_from: z.int().nonnegative(),
  messages: z.array(chatMessage),
  turn: chatTurn.nullable(),
});
