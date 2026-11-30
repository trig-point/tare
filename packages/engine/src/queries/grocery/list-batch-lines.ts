import type { Database } from "better-sqlite3";

export type ListBatchLinesParams = {
  batch_id: number;
};

export type ListBatchLinesResult = {
  number: number;
  state: string;
  revision: number;
  draft: string;
  provenance: string;
  barcode_format: string | null;
  restore_hold: number;
};

export function listBatchLines(
  db: Database,
  params: ListBatchLinesParams,
): ListBatchLinesResult[] {
  const sql = `
	SELECT number, state, revision, draft, provenance, barcode_format, restore_hold
	FROM grocery_batch_lines WHERE batch_id = ? ORDER BY number;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.batch_id]);

  return rows.map((data) => mapArrayToListBatchLinesResult(data));
}

function mapArrayToListBatchLinesResult(data: any) {
  const result: ListBatchLinesResult = {
    number: data[0],
    state: data[1],
    revision: data[2],
    draft: data[3],
    provenance: data[4],
    barcode_format: data[5],
    restore_hold: data[6],
  };
  return result;
}
