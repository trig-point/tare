import type { Database } from "better-sqlite3";

export type ReleaseRestoredFreezesResult = {
  changes: number;
};

export function releaseRestoredFreezes(
  db: Database,
): ReleaseRestoredFreezesResult {
  const sql = `
	UPDATE grocery_freezes SET state = 'released' WHERE state = 'frozen' AND EXISTS (
	  SELECT 1 FROM grocery_freeze_lines AS frozen
	  JOIN grocery_order_lines AS line ON line.id = frozen.line_id
	  WHERE frozen.freeze_id = grocery_freezes.id AND line.state IN ('held', 'needs_attention')
	    AND line.revision IN (frozen.line_revision, frozen.line_revision + 1)
	);
	
	`;
  return db.prepare(sql).run() as ReleaseRestoredFreezesResult;
}
