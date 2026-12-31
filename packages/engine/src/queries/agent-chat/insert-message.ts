import type { Database } from "better-sqlite3";

export type InsertMessageParams = {
  chat_id: number;
  role: string;
  content: string;
  created_at: string;
};

export type InsertMessageResult = {
  id: number;
};

export function insertMessage(
  db: Database,
  params: InsertMessageParams,
): InsertMessageResult | null {
  const sql = `
	INSERT INTO agent_chat_messages (chat_id, role, content, created_at)
	VALUES (?, ?, ?, ?) RETURNING id;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.chat_id, params.role, params.content, params.created_at]);

  return res ? mapArrayToInsertMessageResult(res) : null;
}

function mapArrayToInsertMessageResult(data: any) {
  const result: InsertMessageResult = {
    id: data[0],
  };
  return result;
}
