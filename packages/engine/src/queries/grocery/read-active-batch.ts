import type { Database } from "better-sqlite3";

export type ReadActiveBatchParams = {
  user_id: number;
  batch_id: number;
};

export type ReadActiveBatchResult = {
  id: number;
};

export function readActiveBatch(
  db: Database,
  params: ReadActiveBatchParams,
): ReadActiveBatchResult[] {
  const sql = `
	SELECT id FROM grocery_batches WHERE user_id = ? AND id = ? AND state = 'active';
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id, params.batch_id]);

  return rows.map((data) => mapArrayToReadActiveBatchResult(data));
}

function mapArrayToReadActiveBatchResult(data: any) {
  const result: ReadActiveBatchResult = {
    id: data[0],
  };
  return result;
}
