import type { Database } from "better-sqlite3";

export type AdvancePlanWeekRevisionParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type AdvancePlanWeekRevisionResult = {
  id: number;
  state: string;
};

export function advancePlanWeekRevision(
  db: Database,
  params: AdvancePlanWeekRevisionParams,
): AdvancePlanWeekRevisionResult[] {
  const sql = `
	UPDATE plan_weeks
	SET revision = revision + 1, state = CASE WHEN state = 'submitted' THEN 'draft' ELSE state END
	WHERE user_id = ? AND id = ? AND revision = ?
	RETURNING id, state
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.id, params.revision]);

  return rows.map((data) => mapArrayToAdvancePlanWeekRevisionResult(data));
}

function mapArrayToAdvancePlanWeekRevisionResult(data: any) {
  const result: AdvancePlanWeekRevisionResult = {
    id: data[0],
    state: data[1],
  };
  return result;
}
