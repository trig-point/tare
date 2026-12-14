import type { Database } from "better-sqlite3";

export type SelectPrepBatchPrepByMutationParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectPrepBatchPrepByMutationResult = {
  batch_id: number;
  prep_day: string;
  spoil_by: string;
  released: string;
};

export function selectPrepBatchPrepByMutation(
  db: Database,
  params: SelectPrepBatchPrepByMutationParams,
): SelectPrepBatchPrepByMutationResult[] {
  const sql = `
	SELECT batch_id, prep_day, spoil_by, released FROM prep_batch_preps
	WHERE user_id = ? AND mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) =>
    mapArrayToSelectPrepBatchPrepByMutationResult(data),
  );
}

function mapArrayToSelectPrepBatchPrepByMutationResult(data: any) {
  const result: SelectPrepBatchPrepByMutationResult = {
    batch_id: data[0],
    prep_day: data[1],
    spoil_by: data[2],
    released: data[3],
  };
  return result;
}
