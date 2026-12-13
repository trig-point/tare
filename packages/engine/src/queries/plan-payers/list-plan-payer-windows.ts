import type { Database } from "better-sqlite3";

export type ListPlanPayerWindowsParams = {
  user_id: number;
};

export type ListPlanPayerWindowsResult = {
  payer_id: number;
  start_minute: number;
  end_minute: number;
};

export function listPlanPayerWindows(
  db: Database,
  params: ListPlanPayerWindowsParams,
): ListPlanPayerWindowsResult[] {
  const sql = `
	SELECT payer_id, start_minute, end_minute
	FROM plan_payer_windows WHERE user_id = ? ORDER BY payer_id, start_minute
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListPlanPayerWindowsResult(data));
}

function mapArrayToListPlanPayerWindowsResult(data: any) {
  const result: ListPlanPayerWindowsResult = {
    payer_id: data[0],
    start_minute: data[1],
    end_minute: data[2],
  };
  return result;
}
