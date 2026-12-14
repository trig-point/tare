import type { Database } from "better-sqlite3";

export type SelectAnsweredLunchQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectAnsweredLunchQuestionResult = {
  id: number;
};

export function selectAnsweredLunchQuestion(
  db: Database,
  params: SelectAnsweredLunchQuestionParams,
): SelectAnsweredLunchQuestionResult | null {
  const sql = `
	SELECT id FROM questions
	WHERE user_id = ? AND kind = 'order_lunch_today' AND subject_ref = ? AND answer IS NOT NULL
	ORDER BY id LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectAnsweredLunchQuestionResult(res) : null;
}

function mapArrayToSelectAnsweredLunchQuestionResult(data: any) {
  const result: SelectAnsweredLunchQuestionResult = {
    id: data[0],
  };
  return result;
}
