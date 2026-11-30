import type { Database } from "better-sqlite3";

export type SelectOwnerBatchParams = {
  user_id: number;
};

export type SelectOwnerBatchResult = {
  id: number;
  user_id: number;
  state: string;
  revision: number;
  generation: number;
  restore_nonce: string;
};

export function selectOwnerBatch(
  db: Database,
  params: SelectOwnerBatchParams,
): SelectOwnerBatchResult[] {
  const sql = `
	SELECT * FROM grocery_batches WHERE user_id = ? AND state = 'active';
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToSelectOwnerBatchResult(data));
}

function mapArrayToSelectOwnerBatchResult(data: any) {
  const result: SelectOwnerBatchResult = {
    id: data[0],
    user_id: data[1],
    state: data[2],
    revision: data[3],
    generation: data[4],
    restore_nonce: data[5],
  };
  return result;
}
