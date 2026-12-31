import type { Database } from "better-sqlite3";

export type SelectToolCallParams = {
  turn_id: number;
  call_id: string;
};

export type SelectToolCallResult = {
  result: string | null;
};

export function selectToolCall(
  db: Database,
  params: SelectToolCallParams,
): SelectToolCallResult | null {
  const sql = `
	SELECT result FROM agent_chat_tool_calls WHERE turn_id = ? AND call_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.turn_id, params.call_id]);

  return res ? mapArrayToSelectToolCallResult(res) : null;
}

function mapArrayToSelectToolCallResult(data: any) {
  const result: SelectToolCallResult = {
    result: data[0],
  };
  return result;
}
