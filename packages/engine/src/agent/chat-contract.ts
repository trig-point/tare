import { z } from "zod";
import { agentRequestCaps } from "./contract.ts";
import {
  foodRowCaps,
  foodRowsRequest,
  foodTurnResult,
  foodTurnRow,
} from "./food-contract.ts";

export const agentChatPath = "/api/agent/chat";
export const agentChatCardPath = `${agentChatPath}/card`;
const chatId = z.int().positive();
export const chatTarget = z.strictObject({ chat_id: chatId });
export const chatStop = chatTarget.extend({ turn_id: chatId });
export const chatStart = chatTarget.extend({
  client_message_id: z.uuid(),
  text: z
    .string()
    .max(agentRequestCaps.characters)
    .refine((value) => value.trim().length > 0),
});
const revision = z.int().nonnegative();
const cardTarget = chatTarget.extend({ card_revision: revision });
const rowIds = z.array(z.uuid()).max(foodRowCaps.rows);
export const chatCardEdit = cardTarget.extend({
  rows: z
    .array(
      foodRowsRequest.shape.rows.element.extend({
        id: z.uuid(),
        eating_out: z.boolean().nullable().optional(),
      }),
    )
    .max(foodRowCaps.rows),
  // Omitted rows are kept. Only these IDs are removed.
  remove_row_ids: rowIds.optional(),
});
export const chatCardConfirm = cardTarget.extend({
  row_ids: rowIds.min(1),
  eaten_at: z.string().max(40).optional(),
});
export const archivedRowLimit = foodRowCaps.rows * 32;
const foodCard = z.object({
  local_day: z.iso.date(),
  dish_key: z.uuid(),
  rows: z
    .array(
      foodTurnRow.extend({
        id: z.uuid(),
        logged: z.boolean(),
        eating_out: z.boolean().optional(),
      }),
    )
    .max(foodRowCaps.rows),
});
export const storedFoodCard = foodCard.extend({
  archived_logged_ids: z.array(z.uuid()).max(archivedRowLimit).default([]),
});
export type StoredFoodCard = z.output<typeof storedFoodCard>;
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
  card_revision: revision,
  card: foodCard.extend({ read_only: z.boolean() }).nullable(),
});
