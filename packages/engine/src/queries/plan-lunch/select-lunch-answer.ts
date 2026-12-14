import type { Database } from "better-sqlite3";

export type SelectLunchAnswerParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectLunchAnswerResult = {
  answer: string | null;
};

export function selectLunchAnswer(
  db: Database,
  params: SelectLunchAnswerParams,
): SelectLunchAnswerResult | null {
  const sql = `
	SELECT answer FROM questions
	WHERE user_id = ? AND kind = 'order_lunch_today' AND subject_ref = ? AND answer IS NOT NULL
	ORDER BY id LIMIT 1
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectLunchAnswerResult(res) : null;
}

function mapArrayToSelectLunchAnswerResult(data: any) {
  const result: SelectLunchAnswerResult = {
    answer: data[0],
  };
  return result;
}
