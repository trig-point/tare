import type { Database } from "better-sqlite3";

export type BumpOrderRevisionData = {
  now: string;
};

export type BumpOrderRevisionParams = {
  id: number;
};

export type BumpOrderRevisionResult = {
  changes: number;
};

export function bumpOrderRevision(
  db: Database,
  data: BumpOrderRevisionData,
  params: BumpOrderRevisionParams,
): BumpOrderRevisionResult {
  const sql = `
	UPDATE grocery_orders SET revision = revision + 1, updated_at = ? WHERE id = ?;
	
	`;
  return db.prepare(sql).run([data.now, params.id]) as BumpOrderRevisionResult;
}
