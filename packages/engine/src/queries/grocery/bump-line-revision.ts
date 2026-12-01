import type { Database } from "better-sqlite3";

export type BumpLineRevisionData = {
  now: string;
};

export type BumpLineRevisionParams = {
  id: number;
};

export type BumpLineRevisionResult = {
  changes: number;
};

export function bumpLineRevision(
  db: Database,
  data: BumpLineRevisionData,
  params: BumpLineRevisionParams,
): BumpLineRevisionResult {
  const sql = `
	UPDATE grocery_order_lines SET scanned_revision = CASE WHEN scanned_revision = revision THEN revision + 1 ELSE scanned_revision END, revision = revision + 1, updated_at = ? WHERE id = ?;
	
	`;
  return db.prepare(sql).run([data.now, params.id]) as BumpLineRevisionResult;
}
