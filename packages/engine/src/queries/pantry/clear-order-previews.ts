import type { Database } from "better-sqlite3";

export type ClearOrderPreviewsResult = {
  changes: number;
};

export function clearOrderPreviews(db: Database): ClearOrderPreviewsResult {
  const sql = `
	UPDATE grocery_order_previews SET state = 'superseded' WHERE state = 'active';
	
	`;
  return db.prepare(sql).run() as ClearOrderPreviewsResult;
}
