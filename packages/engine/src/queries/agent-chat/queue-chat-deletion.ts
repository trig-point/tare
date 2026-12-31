import type { Database } from "better-sqlite3";

export type QueueChatDeletionParams = {
  user_id: number | null;
  address: string;
  conversation_id: string;
};

export type QueueChatDeletionResult = {
  changes: number;
  lastInsertRowid: number;
};

export function queueChatDeletion(
  db: Database,
  params: QueueChatDeletionParams,
): QueueChatDeletionResult {
  const sql = `
	INSERT OR IGNORE INTO agent_chat_deletions (user_id, address, conversation_id)
	VALUES (?, ?, ?);
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.address,
      params.conversation_id,
    ]) as QueueChatDeletionResult;
}
