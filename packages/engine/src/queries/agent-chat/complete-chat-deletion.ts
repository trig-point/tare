import type { Database } from "better-sqlite3";

export type CompleteChatDeletionParams = {
  user_id: number;
  address: string;
  conversation_id: string;
};

export type CompleteChatDeletionResult = {
  changes: number;
};

export function completeChatDeletion(
  db: Database,
  params: CompleteChatDeletionParams,
): CompleteChatDeletionResult {
  const sql = `
	DELETE FROM agent_chat_deletions
	WHERE user_id = ? AND address = ? AND conversation_id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.address,
      params.conversation_id,
    ]) as CompleteChatDeletionResult;
}
