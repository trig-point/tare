import type { Database } from "better-sqlite3";

export type RedraftBatchLineData = {
  draft: string;
  provenance: string;
  barcode_format: string | null;
};

export type RedraftBatchLineParams = {
  batch_id: number;
  number: number;
};

export type RedraftBatchLineResult = {
  changes: number;
};

export function redraftBatchLine(
  db: Database,
  data: RedraftBatchLineData,
  params: RedraftBatchLineParams,
): RedraftBatchLineResult {
  const sql = `
	UPDATE grocery_batch_lines
	SET state = 'draft', revision = revision + 1, draft = ?,
	  provenance = ?,
	  barcode_format = ?, plan = NULL, confirmed_plan = NULL,
	  predecessors = '[]', substitutions = '[]'
	WHERE batch_id = ? AND number = ? AND state = 'executing' AND restore_hold = 0;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.draft,
      data.provenance,
      data.barcode_format,
      params.batch_id,
      params.number,
    ]) as RedraftBatchLineResult;
}
