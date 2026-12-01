import type { Database } from "better-sqlite3";

export type FreezeBatchLineData = {
  plan: string | null;
  predecessors: string;
};

export type FreezeBatchLineParams = {
  batch_id: number;
  number: number;
};

export type FreezeBatchLineResult = {
  changes: number;
};

export function freezeBatchLine(
  db: Database,
  data: FreezeBatchLineData,
  params: FreezeBatchLineParams,
): FreezeBatchLineResult {
  const sql = `
	UPDATE grocery_batch_lines
	SET state = 'ready', plan = ?, confirmed_plan = ?,
	    predecessors = ?, revision = revision + 1
	WHERE batch_id = ? AND number = ? AND state = 'draft' AND restore_hold = 0;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.plan,
      data.plan,
      data.predecessors,
      params.batch_id,
      params.number,
    ]) as FreezeBatchLineResult;
}
