import type { Database } from "better-sqlite3";

export type ModelMessagesParams = {
  chat_id: number;
  history_from: number;
  message_limit: number;
};

export type ModelMessagesResult = {
  role: string;
  content: string;
};

export function modelMessages(
  db: Database,
  params: ModelMessagesParams,
): ModelMessagesResult[] {
  const sql = `
	SELECT role, content FROM agent_chat_messages
	WHERE chat_id = ? AND id > ? AND role IN ('user', 'assistant')
	ORDER BY id DESC LIMIT ?;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.chat_id, params.history_from, params.message_limit]);

  return rows.map((data) => mapArrayToModelMessagesResult(data));
}

function mapArrayToModelMessagesResult(data: any) {
  const result: ModelMessagesResult = {
    role: data[0],
    content: data[1],
  };
  return result;
}
