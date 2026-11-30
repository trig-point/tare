import type { Database } from "better-sqlite3";

export type DeleteBatchDraftsParams = {
  batch_id: number;
};

export type DeleteBatchDraftsResult = {
  changes: number;
};

export function deleteBatchDrafts(
  db: Database,
  params: DeleteBatchDraftsParams,
): DeleteBatchDraftsResult {
  const sql = `
	DELETE FROM grocery_batch_lines WHERE batch_id = ?;
	
	`;
  return db.prepare(sql).run([params.batch_id]) as DeleteBatchDraftsResult;
}
