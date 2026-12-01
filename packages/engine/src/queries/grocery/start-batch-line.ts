import type { Database } from "better-sqlite3";

export type StartBatchLineData = {
  plan: string | null;
  substitutions: string | null;
};

export type StartBatchLineParams = {
  batch_id: number;
  number: number;
};

export type StartBatchLineResult = {
  changes: number;
};

export function startBatchLine(
  db: Database,
  data: StartBatchLineData,
  params: StartBatchLineParams,
): StartBatchLineResult {
  const sql = `
	UPDATE grocery_batch_lines
	SET state = 'executing', plan = ?, substitutions = ?,
	    revision = revision + 1
	WHERE batch_id = ? AND number = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.plan,
      data.substitutions,
      params.batch_id,
      params.number,
    ]) as StartBatchLineResult;
}
