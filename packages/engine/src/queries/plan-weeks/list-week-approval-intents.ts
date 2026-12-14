import type { Database } from "better-sqlite3";

export type ListWeekApprovalIntentsParams = {
  user_id: number;
  approval_id: number;
};

export type ListWeekApprovalIntentsResult = {
  intent_id: number;
};

export function listWeekApprovalIntents(
  db: Database,
  params: ListWeekApprovalIntentsParams,
): ListWeekApprovalIntentsResult[] {
  const sql = `
	SELECT intent_id FROM plan_week_approval_intents
	WHERE user_id = ? AND approval_id = ?
	ORDER BY intent_id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.approval_id]);

  return rows.map((data) => mapArrayToListWeekApprovalIntentsResult(data));
}

function mapArrayToListWeekApprovalIntentsResult(data: any) {
  const result: ListWeekApprovalIntentsResult = {
    intent_id: data[0],
  };
  return result;
}
