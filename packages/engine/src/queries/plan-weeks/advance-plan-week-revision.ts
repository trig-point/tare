import type { Database } from "better-sqlite3";

export type AdvancePlanWeekRevisionParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type AdvancePlanWeekRevisionResult = {
  id: number;
};

export function advancePlanWeekRevision(
  db: Database,
  params: AdvancePlanWeekRevisionParams,
): AdvancePlanWeekRevisionResult[] {
  const sql = `
	UPDATE plan_weeks SET revision = revision + 1
	WHERE user_id = ? AND id = ? AND revision = ?
	RETURNING id
	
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
  };
  return result;
}
