import type { Database } from "better-sqlite3";

export type HoldBatchLineParams = {
  batch_id: number;
  number: number;
};

export type HoldBatchLineResult = {
  changes: number;
};

export function holdBatchLine(
  db: Database,
  params: HoldBatchLineParams,
): HoldBatchLineResult {
  const sql = `
	UPDATE grocery_batch_lines SET restore_hold = 1, revision = revision + 1
	WHERE batch_id = ? AND number = ? AND state = 'executing' AND restore_hold = 0;
	
	`;
  return db
    .prepare(sql)
    .run([params.batch_id, params.number]) as HoldBatchLineResult;
}
