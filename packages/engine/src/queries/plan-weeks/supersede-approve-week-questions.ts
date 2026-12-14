import type { Database } from "better-sqlite3";

export type SupersedeApproveWeekQuestionsData = {
  now: string | null;
};

export type SupersedeApproveWeekQuestionsParams = {
  user_id: number;
  subject_ref: string;
};

export type SupersedeApproveWeekQuestionsResult = {
  id: number;
};

export function supersedeApproveWeekQuestions(
  db: Database,
  data: SupersedeApproveWeekQuestionsData,
  params: SupersedeApproveWeekQuestionsParams,
): SupersedeApproveWeekQuestionsResult[] {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND subject_ref = ? AND status = 'open'
	  AND kind = 'approve_week'
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.subject_ref]);

  return rows.map((data) =>
    mapArrayToSupersedeApproveWeekQuestionsResult(data),
  );
}

function mapArrayToSupersedeApproveWeekQuestionsResult(data: any) {
  const result: SupersedeApproveWeekQuestionsResult = {
    id: data[0],
  };
  return result;
}
