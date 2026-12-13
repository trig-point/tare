import type { Database } from "better-sqlite3";

export type DeleteOrderLinesParams = {
  user_id: number;
  intent_id: number;
};

export type DeleteOrderLinesResult = {
  changes: number;
};

export function deleteOrderLines(
  db: Database,
  params: DeleteOrderLinesParams,
): DeleteOrderLinesResult {
  const sql = `
	DELETE FROM plan_order_lines WHERE user_id = ? AND intent_id = ?
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.intent_id]) as DeleteOrderLinesResult;
}
