import type { Database } from "better-sqlite3";

export type InsertToolCallParams = {
  turn_id: number | null;
  call_id: string;
};

export type InsertToolCallResult = {
  changes: number;
  lastInsertRowid: number;
};

export function insertToolCall(
  db: Database,
  params: InsertToolCallParams,
): InsertToolCallResult {
  const sql = `
	INSERT INTO agent_chat_tool_calls (turn_id, call_id) VALUES (?, ?)
	ON CONFLICT (turn_id, call_id) DO NOTHING;
	
	`;
  return db
    .prepare(sql)
    .run([params.turn_id, params.call_id]) as InsertToolCallResult;
}
