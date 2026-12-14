import type { Database } from "better-sqlite3";

export type SelectOpenWeekApprovalQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectOpenWeekApprovalQuestionResult = {
  id: number;
  prompt: string;
};

export function selectOpenWeekApprovalQuestion(
  db: Database,
  params: SelectOpenWeekApprovalQuestionParams,
): SelectOpenWeekApprovalQuestionResult | null {
  const sql = `
	SELECT id, prompt FROM questions
	WHERE user_id = ? AND kind = 'approve_week' AND subject_ref = ? AND status = 'open'
	ORDER BY id DESC LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectOpenWeekApprovalQuestionResult(res) : null;
}

function mapArrayToSelectOpenWeekApprovalQuestionResult(data: any) {
  const result: SelectOpenWeekApprovalQuestionResult = {
    id: data[0],
    prompt: data[1],
  };
  return result;
}
