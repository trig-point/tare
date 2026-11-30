import type { Database } from "better-sqlite3";

export type ScanOrderLineData = {
  code: string | null;
  format: string | null;
  now: string;
};

export type ScanOrderLineParams = {
  id: number;
};

export type ScanOrderLineResult = {
  changes: number;
};

export function scanOrderLine(
  db: Database,
  data: ScanOrderLineData,
  params: ScanOrderLineParams,
): ScanOrderLineResult {
  const sql = `
	UPDATE grocery_order_lines SET scanned_barcode = ?, scanned_format = ?,
	  scanned_revision = revision + 1, revision = revision + 1, updated_at = ? WHERE id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([data.code, data.format, data.now, params.id]) as ScanOrderLineResult;
}
