import type { Database } from "better-sqlite3";

export type ApprovePlanWeekParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type ApprovePlanWeekResult = {
  id: number;
};

export function approvePlanWeek(
  db: Database,
  params: ApprovePlanWeekParams,
): ApprovePlanWeekResult[] {
  const sql = `
	UPDATE plan_weeks SET state = 'approved'
	WHERE user_id = ? AND id = ? AND state = 'submitted' AND revision = ?
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.id, params.revision]);

  return rows.map((data) => mapArrayToApprovePlanWeekResult(data));
}

function mapArrayToApprovePlanWeekResult(data: any) {
  const result: ApprovePlanWeekResult = {
    id: data[0],
  };
  return result;
}
