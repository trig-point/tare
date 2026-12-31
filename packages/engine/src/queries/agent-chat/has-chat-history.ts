import type { Database } from "better-sqlite3";

export type HasChatHistoryParams = {
  chat_id: number;
  history_from: number;
};

export type HasChatHistoryResult = {
  id: number;
};

export function hasChatHistory(
  db: Database,
  params: HasChatHistoryParams,
): HasChatHistoryResult | null {
  const sql = `
	SELECT id FROM agent_chat_messages
	WHERE chat_id = ? AND id > ? AND role != 'divider'
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.chat_id, params.history_from]);

  return res ? mapArrayToHasChatHistoryResult(res) : null;
}

function mapArrayToHasChatHistoryResult(data: any) {
  const result: HasChatHistoryResult = {
    id: data[0],
  };
  return result;
}
