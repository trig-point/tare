import type { Database } from "better-sqlite3";

export type UpdateBatchDraftData = {
  draft: string;
  provenance: string;
  barcode_format: string | null;
};

export type UpdateBatchDraftParams = {
  batch_id: number;
  number: number;
};

export type UpdateBatchDraftResult = {
  changes: number;
};

export function updateBatchDraft(
  db: Database,
  data: UpdateBatchDraftData,
  params: UpdateBatchDraftParams,
): UpdateBatchDraftResult {
  const sql = `
	UPDATE grocery_batch_lines
	SET draft = ?, provenance = ?, barcode_format = ?, revision = revision + 1
	WHERE batch_id = ? AND number = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.draft,
      data.provenance,
      data.barcode_format,
      params.batch_id,
      params.number,
    ]) as UpdateBatchDraftResult;
}
