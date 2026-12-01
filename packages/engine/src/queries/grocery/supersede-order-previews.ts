import type { Database } from "better-sqlite3";

export type SupersedeOrderPreviewsParams = {
  order_id: number;
};

export type SupersedeOrderPreviewsResult = {
  changes: number;
};

export function supersedeOrderPreviews(
  db: Database,
  params: SupersedeOrderPreviewsParams,
): SupersedeOrderPreviewsResult {
  const sql = `
	UPDATE grocery_order_previews SET state = 'superseded'
	WHERE order_id = ? AND state = 'active';
	
	`;
  return db.prepare(sql).run([params.order_id]) as SupersedeOrderPreviewsResult;
}
