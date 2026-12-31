import type { Database } from "better-sqlite3";

export type ListMessagesParams = {
  chat_id: number;
  after_id: number;
};

export type ListMessagesResult = {
  id: number;
  role: string;
  content: string;
};

export function listMessages(
  db: Database,
  params: ListMessagesParams,
): ListMessagesResult[] {
  const sql = `
	SELECT id, role, content FROM agent_chat_messages
	WHERE chat_id = ? AND id > ?
	ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.chat_id, params.after_id]);

  return rows.map((data) => mapArrayToListMessagesResult(data));
}

function mapArrayToListMessagesResult(data: any) {
  const result: ListMessagesResult = {
    id: data[0],
    role: data[1],
    content: data[2],
  };
  return result;
}
