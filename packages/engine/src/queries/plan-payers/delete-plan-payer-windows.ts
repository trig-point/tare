import type { Database } from "better-sqlite3";

export type DeletePlanPayerWindowsParams = {
  user_id: number;
  payer_id: number;
};

export type DeletePlanPayerWindowsResult = {
  changes: number;
};

export function deletePlanPayerWindows(
  db: Database,
  params: DeletePlanPayerWindowsParams,
): DeletePlanPayerWindowsResult {
  const sql = `
	DELETE FROM plan_payer_windows WHERE user_id = ? AND payer_id = ?
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.payer_id]) as DeletePlanPayerWindowsResult;
}
