import type { Database } from "better-sqlite3";

export type RemoveBatchLineParams = {
  batch_id: number;
  number: number;
};

export type RemoveBatchLineResult = {
  number: number;
};

export function removeBatchLine(
  db: Database,
  params: RemoveBatchLineParams,
): RemoveBatchLineResult[] {
  const sql = `
	DELETE FROM grocery_batch_lines
	WHERE batch_id = ? AND number = ? AND state = 'draft' AND restore_hold = 0
	  AND NOT EXISTS (
	    SELECT 1 FROM grocery_batch_request_ids
	    WHERE batch_id = ? AND line_number = ?
	  )
	RETURNING number;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.batch_id, params.number, params.batch_id, params.number]);

  return rows.map((data) => mapArrayToRemoveBatchLineResult(data));
}

function mapArrayToRemoveBatchLineResult(data: any) {
  const result: RemoveBatchLineResult = {
    number: data[0],
  };
  return result;
}
