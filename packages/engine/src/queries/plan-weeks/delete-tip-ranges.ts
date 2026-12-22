import type { Database } from "better-sqlite3";

export type DeleteTipRangesParams = {
  user_id: number;
};

export type DeleteTipRangesResult = {
  changes: number;
};

export function deleteTipRanges(
  db: Database,
  params: DeleteTipRangesParams,
): DeleteTipRangesResult {
  const sql = `
	DELETE FROM plan_tip_ranges WHERE user_id = ?
	
	`;
  return db.prepare(sql).run([params.user_id]) as DeleteTipRangesResult;
}
