import type { Database } from "better-sqlite3";

export type RequestPlanWeekChangesData = {
  note: string | null;
};

export type RequestPlanWeekChangesParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type RequestPlanWeekChangesResult = {
  id: number;
};

export function requestPlanWeekChanges(
  db: Database,
  data: RequestPlanWeekChangesData,
  params: RequestPlanWeekChangesParams,
): RequestPlanWeekChangesResult[] {
  const sql = `
	UPDATE plan_weeks SET state = 'changes_requested', change_note = ?
	WHERE user_id = ? AND id = ? AND state = 'submitted' AND revision = ?
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.note, params.user_id, params.id, params.revision]);

  return rows.map((data) => mapArrayToRequestPlanWeekChangesResult(data));
}

function mapArrayToRequestPlanWeekChangesResult(data: any) {
  const result: RequestPlanWeekChangesResult = {
    id: data[0],
  };
  return result;
}
