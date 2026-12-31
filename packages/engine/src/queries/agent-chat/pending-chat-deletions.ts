import type { Database } from "better-sqlite3";

export type PendingChatDeletionsParams = {
  user_id: number;
};

export type PendingChatDeletionsResult = {
  address: string;
  conversation_id: string;
};

export function pendingChatDeletions(
  db: Database,
  params: PendingChatDeletionsParams,
): PendingChatDeletionsResult[] {
  const sql = `
	SELECT address, conversation_id FROM agent_chat_deletions WHERE user_id = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToPendingChatDeletionsResult(data));
}

function mapArrayToPendingChatDeletionsResult(data: any) {
  const result: PendingChatDeletionsResult = {
    address: data[0],
    conversation_id: data[1],
  };
  return result;
}
