import type { Database } from "better-sqlite3";

export type DeletePlanPayerParams = {
  user_id: number;
  id: number;
};

export type DeletePlanPayerResult = {
  changes: number;
};

export function deletePlanPayer(
  db: Database,
  params: DeletePlanPayerParams,
): DeletePlanPayerResult {
  const sql = `
	DELETE FROM plan_payers WHERE user_id = ? AND id = ?
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.id]) as DeletePlanPayerResult;
}
