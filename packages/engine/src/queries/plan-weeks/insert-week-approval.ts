import type { Database } from "better-sqlite3";

export type InsertWeekApprovalParams = {
  user_id: number;
  week_id: number;
  revision: number;
  protein_floor_g: number;
  kcal_ceiling: number;
  mutation_id: string;
  approved_at: string;
};

export type InsertWeekApprovalResult = {
  id: number;
};

export function insertWeekApproval(
  db: Database,
  params: InsertWeekApprovalParams,
): InsertWeekApprovalResult | null {
  const sql = `
	INSERT INTO plan_week_approvals (user_id, week_id, revision, protein_floor_g, kcal_ceiling, mutation_id, approved_at)
	VALUES (?, ?, ?, ?, ?, ?, ?)
	RETURNING id
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.week_id,
      params.revision,
      params.protein_floor_g,
      params.kcal_ceiling,
      params.mutation_id,
      params.approved_at,
    ]);

  return res ? mapArrayToInsertWeekApprovalResult(res) : null;
}

function mapArrayToInsertWeekApprovalResult(data: any) {
  const result: InsertWeekApprovalResult = {
    id: data[0],
  };
  return result;
}
