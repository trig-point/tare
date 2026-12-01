import type { Database } from "better-sqlite3";

export type HoldRestoredBatchLinesResult = {
  changes: number;
};

export function holdRestoredBatchLines(
  db: Database,
): HoldRestoredBatchLinesResult {
  const sql = `
	UPDATE grocery_batch_lines SET restore_hold = 1, revision = revision + 1
	WHERE state IN ('draft', 'ready', 'executing')
	  AND batch_id IN (SELECT id FROM grocery_batches WHERE state = 'active')
	  AND EXISTS (SELECT 1 FROM pantry_backup_marker);
	
	`;
  return db.prepare(sql).run() as HoldRestoredBatchLinesResult;
}
