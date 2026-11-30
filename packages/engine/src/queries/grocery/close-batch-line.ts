import type { Database } from "better-sqlite3";

export type CloseBatchLineData = {
  state: string;
};

export type CloseBatchLineParams = {
  batch_id: number;
  number: number;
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
	UPDATE grocery_batch_lines SET state = ?, revision = revision + 1
	WHERE batch_id = ? AND number = ? AND state != 'finished';
	
	`;
  return db
    .prepare(sql)
    .run([data.state, params.batch_id, params.number]) as CloseBatchLineResult;
}
