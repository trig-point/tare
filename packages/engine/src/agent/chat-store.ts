import type { Database } from "better-sqlite3";
import { z } from "zod";
import { writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { advanceChatHistory } from "../queries/agent-chat/advance-chat-history.ts";
import { deleteChat } from "../queries/agent-chat/delete-chat.ts";
import { deleteExpiredMessages } from "../queries/agent-chat/delete-expired-messages.ts";
import { hasChatHistory } from "../queries/agent-chat/has-chat-history.ts";
import { insertMessage } from "../queries/agent-chat/insert-message.ts";
import { listEmptyChats } from "../queries/agent-chat/list-empty-chats.ts";
import { resetChatHistory } from "../queries/agent-chat/reset-chat-history.ts";
import { selectChat } from "../queries/agent-chat/select-chat.ts";
import { selectLatestTurn } from "../queries/agent-chat/select-latest-turn.ts";
import { updateChatProgress } from "../queries/agent-chat/update-chat-progress.ts";
import { chatTurn } from "./chat-contract.ts";

export const decodeProgress = (progress: string | null) =>
  progress === null ? undefined : progressSchema.parse(JSON.parse(progress));

const baseProgress = z.object({
  chat: z.string(),
  event: z.int().nonnegative(),
});
const progressSchema = z.discriminatedUnion("kind", [
  baseProgress.extend({ kind: z.literal("chat") }),
  baseProgress.extend({
    kind: z.literal("turn"),
    turn: z.string(),
    reply: z.string().optional(),
    replyComplete: z.boolean().optional(),
    endTurnAccepted: z.boolean().optional(),
    waitingForReply: z.boolean().optional(),
  }),
]);

export type Chat = NonNullable<ReturnType<typeof selectChat>>;

export function currentChat(db: Database, user_id: number, id: number) {
  const chat = selectChat(db, { user_id });
  if (!chat || chat.id !== id) throw new OperationError(409, "chat_changed");
  return chat;
}

export function decodeTurn(
  row: Pick<
    NonNullable<ReturnType<typeof selectLatestTurn>>,
    "id" | "state" | "result"
  >,
) {
  return chatTurn.parse({
    id: row.id,
    state: row.state,
    result: row.result === null ? null : JSON.parse(row.result),
  });
}

export function activeTurn(db: Database, chat_id: number) {
  const turn = selectLatestTurn(db, { chat_id });
  return turn && turn.state !== "finished" ? turn : null;
}

export function requireIdleChat(db: Database, chatId: number) {
  if (activeTurn(db, chatId)) throw new OperationError(409, "turn_active");
}

/** Clears the saved driver conversation inside its caller's write transaction. */
export function dropChatReference(db: Database, id: number) {
  updateChatProgress(db, { progress: null }, { id });
}

export function resetHistory(
  db: Database,
  chat: Chat,
  created_at: string,
  metadata: Pick<Chat, "local_day" | "definition" | "history"> = chat,
  divider: "always" | "when_history" = "when_history",
) {
  dropChatReference(db, chat.id);
  let history_from = chat.history_from;
  if (
    divider === "always" ||
    hasChatHistory(db, { chat_id: chat.id, history_from })
  ) {
    const divider = insertMessage(db, {
      chat_id: chat.id,
      role: "divider",
      content: "",
      created_at,
    });
    if (!divider) throw new Error("Missing chat divider");
    history_from = divider.id;
  }
  const { local_day, definition, history } = metadata;
  resetChatHistory(
    db,
    { history_from, local_day, definition, history },
    { id: chat.id },
  );
  return {
    ...chat,
    history_from,
    local_day,
    definition,
    history,
    progress: null,
  };
}

export function removeChat(db: Database, id: number) {
  dropChatReference(db, id);
  deleteChat(db, { id });
}

const retentionMs = 30 * 24 * 60 * 60 * 1000;

export function cleanAgentChats(db: Database, now: Date) {
  const cutoff = new Date(now.getTime() - retentionMs).toISOString();
  return writeTransaction(db, () => {
    const expired = deleteExpiredMessages(db, { cutoff });
    const lastDeleted = new Map<number, number>();
    for (const { id, chat_id } of expired)
      lastDeleted.set(chat_id, Math.max(lastDeleted.get(chat_id) ?? 0, id));
    for (const [id, through_id] of lastDeleted)
      advanceChatHistory(db, { through_id }, { id });
    const empty = listEmptyChats(db);
    for (const { id } of empty) removeChat(db, id);
    return `agent_chats_deleted:${empty.length}`;
  });
}
