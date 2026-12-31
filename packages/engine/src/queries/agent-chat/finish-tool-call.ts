import type { Database } from "better-sqlite3";

export type FinishToolCallData = {
  result: string | null;
};

export type FinishToolCallParams = {
  turn_id: number;
  call_id: string;
};

export type FinishToolCallResult = {
  changes: number;
};

export function finishToolCall(
  db: Database,
  data: FinishToolCallData,
  params: FinishToolCallParams,
): FinishToolCallResult {
  const sql = `
	UPDATE agent_chat_tool_calls SET result = ? WHERE turn_id = ? AND call_id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([data.result, params.turn_id, params.call_id]) as FinishToolCallResult;
}
