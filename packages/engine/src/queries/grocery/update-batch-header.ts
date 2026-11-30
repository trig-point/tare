import type { Database } from "better-sqlite3";

export type UpdateBatchHeaderData = {
  state: string;
};

export type UpdateBatchHeaderParams = {
  user_id: number;
  batch_id: number;
};

export type UpdateBatchHeaderResult = {
  changes: number;
};

export function updateBatchHeader(
  db: Database,
  data: UpdateBatchHeaderData,
  params: UpdateBatchHeaderParams,
): UpdateBatchHeaderResult {
  const sql = `
	UPDATE grocery_batches SET state = ?, revision = revision + 1
	WHERE user_id = ? AND id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.state,
      params.user_id,
      params.batch_id,
    ]) as UpdateBatchHeaderResult;
}
