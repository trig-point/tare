import type { Database } from "better-sqlite3";

export type CloseBatchLineData = {
  state: string;
  settle: number;
};

export type CloseBatchLineParams = {
  batch_id: number;
  number: number;
  settle: number;
  state: string;
};

export type CloseBatchLineResult = {
  changes: number;
};

export function closeBatchLine(
  db: Database,
  data: CloseBatchLineData,
  params: CloseBatchLineParams,
): CloseBatchLineResult {
  const sql = `
	UPDATE grocery_batch_lines SET state = ?, revision = revision + 1,
	  restore_hold = CASE WHEN CAST(? AS INTEGER) = 1 THEN 0 ELSE restore_hold END
	WHERE batch_id = ? AND number = ? AND state != 'finished'
	  AND (CAST(? AS INTEGER) = 0 OR ? != 'finished' OR plan IS NOT NULL);
	
	`;
  return db
    .prepare(sql)
    .run([
      data.state,
      data.settle,
      params.batch_id,
      params.number,
      params.settle,
      params.state,
    ]) as CloseBatchLineResult;
}
