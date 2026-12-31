import type { Database } from "better-sqlite3";
import { z } from "zod";
import { writeTransaction } from "../db.ts";
import { OperationError } from "../operations/registry.ts";
import { deleteChat } from "../queries/agent-chat/delete-chat.ts";
import { insertMessage } from "../queries/agent-chat/insert-message.ts";
import { listExpiredChats } from "../queries/agent-chat/list-expired-chats.ts";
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
  baseProgress.extend({ kind: z.literal("turn"), turn: z.string() }),
]);

export type Chat = NonNullable<ReturnType<typeof selectChat>>;

export function currentChat(db: Database, user_id: number, id: number) {
  const chat = selectChat(db, { user_id });
  if (!chat || chat.id !== id) throw new OperationError(409, "chat_changed");
  return chat;
}

export function decodeTurn(
  row: NonNullable<ReturnType<typeof selectLatestTurn>>,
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
function dropChatReference(db: Database, id: number, updated_at: string) {
  updateChatProgress(db, { updated_at, progress: null }, { id });
}

export function resetHistory(
  db: Database,
  chat: Chat,
  local_day: string,
  definition: string | null,
  updated_at: string,
) {
  dropChatReference(db, chat.id, updated_at);
  const message = insertMessage(db, {
    chat_id: chat.id,
    role: "divider",
    content: "",
  });
  if (!message) throw new Error("Missing chat divider");
  resetChatHistory(
    db,
    {
      history_from: message.id,
      local_day,
      definition,
      updated_at,
    },
    { id: chat.id },
  );
  return {
    ...chat,
    history_from: message.id,
    progress: null,
    local_day,
    definition,
    updated_at,
  };
}

export function removeChat(db: Database, id: number, now: string) {
  dropChatReference(db, id, now);
  deleteChat(db, { id });
}

const retentionMs = 30 * 24 * 60 * 60 * 1000;

export function cleanAgentChats(db: Database, now: Date) {
  const cutoff = new Date(now.getTime() - retentionMs).toISOString();
  return writeTransaction(db, () => {
    const expired = listExpiredChats(db, { cutoff });
    for (const { id } of expired) removeChat(db, id, now.toISOString());
    return `agent_chats_deleted:${expired.length}`;
  });
}
