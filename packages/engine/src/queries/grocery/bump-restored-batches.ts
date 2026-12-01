import type { Database } from "better-sqlite3";

export type BumpRestoredBatchesResult = {
  changes: number;
};

export function bumpRestoredBatches(db: Database): BumpRestoredBatchesResult {
  const sql = `
	UPDATE grocery_batches SET revision = revision + 1
	WHERE state = 'active'
	  AND id IN (SELECT batch_id FROM grocery_batch_lines WHERE state IN ('draft', 'ready', 'executing'))
	  AND EXISTS (SELECT 1 FROM pantry_backup_marker);
	
	`;
  return db.prepare(sql).run() as BumpRestoredBatchesResult;
}
