import type { Database } from "better-sqlite3";

export type DeleteChatParams = {
  id: number;
};

export type DeleteChatResult = {
  changes: number;
};

export function deleteChat(
  db: Database,
  params: DeleteChatParams,
): DeleteChatResult {
  const sql = `
	DELETE FROM agent_chats WHERE id = ?;
	
	`;
  return db.prepare(sql).run([params.id]) as DeleteChatResult;
}
