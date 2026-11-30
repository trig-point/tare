import type { Database } from "better-sqlite3";

export type SelectBatchParams = {
  user_id: number;
  batch_id: number;
};

export type SelectBatchResult = {
  id: number;
  user_id: number;
  state: string;
  revision: number;
  generation: number;
  restore_nonce: string;
};

export function selectBatch(
  db: Database,
  params: SelectBatchParams,
): SelectBatchResult | null {
  const sql = `
	SELECT * FROM grocery_batches WHERE user_id = ? AND id = ?;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.batch_id]);

  return res ? mapArrayToSelectBatchResult(res) : null;
}

function mapArrayToSelectBatchResult(data: any) {
  const result: SelectBatchResult = {
    id: data[0],
    user_id: data[1],
    state: data[2],
    revision: data[3],
    generation: data[4],
    restore_nonce: data[5],
  };
  return result;
}
