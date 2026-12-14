import type { Database } from "better-sqlite3";

export type SubmitPlanWeekData = {
  protein_floor_g: number | null;
  kcal_ceiling: number | null;
  now: string | null;
};

export type SubmitPlanWeekParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type SubmitPlanWeekResult = {
  id: number;
};

export function submitPlanWeek(
  db: Database,
  data: SubmitPlanWeekData,
  params: SubmitPlanWeekParams,
): SubmitPlanWeekResult[] {
  const sql = `
	UPDATE plan_weeks
	SET state = 'submitted', change_note = NULL, submitted_revision = revision,
	  submitted_protein_floor_g = ?, submitted_kcal_ceiling = ?, submitted_at = ?
	WHERE user_id = ? AND id = ? AND revision = ? AND state IN ('draft', 'changes_requested')
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      data.protein_floor_g,
      data.kcal_ceiling,
      data.now,
      params.user_id,
      params.id,
      params.revision,
    ]);

  return rows.map((data) => mapArrayToSubmitPlanWeekResult(data));
}

function mapArrayToSubmitPlanWeekResult(data: any) {
  const result: SubmitPlanWeekResult = {
    id: data[0],
  };
  return result;
}
