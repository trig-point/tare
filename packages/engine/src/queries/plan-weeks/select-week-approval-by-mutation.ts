import type { Database } from "better-sqlite3";

export type SelectWeekApprovalByMutationParams = {
  user_id: number;
  mutation_id: string;
};

export type SelectWeekApprovalByMutationResult = {
  id: number;
  week_id: number;
  revision: number;
};

export function selectWeekApprovalByMutation(
  db: Database,
  params: SelectWeekApprovalByMutationParams,
): SelectWeekApprovalByMutationResult[] {
  const sql = `
	SELECT id, week_id, revision FROM plan_week_approvals
	WHERE user_id = ? AND mutation_id = ?
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.mutation_id]);

  return rows.map((data) => mapArrayToSelectWeekApprovalByMutationResult(data));
}

function mapArrayToSelectWeekApprovalByMutationResult(data: any) {
  const result: SelectWeekApprovalByMutationResult = {
    id: data[0],
    week_id: data[1],
    revision: data[2],
  };
  return result;
}
