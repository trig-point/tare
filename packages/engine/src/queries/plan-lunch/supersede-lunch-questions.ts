import type { Database } from "better-sqlite3";

export type SupersedeLunchQuestionsData = {
  now: string | null;
};

export type SupersedeLunchQuestionsParams = {
  user_id: number;
  subject_ref: string;
};

export type SupersedeLunchQuestionsResult = {
  id: number;
};

export function supersedeLunchQuestions(
  db: Database,
  data: SupersedeLunchQuestionsData,
  params: SupersedeLunchQuestionsParams,
): SupersedeLunchQuestionsResult[] {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND subject_ref = ? AND status = 'open'
	  AND kind = 'order_lunch_today'
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.subject_ref]);

  return rows.map((data) => mapArrayToSupersedeLunchQuestionsResult(data));
}

function mapArrayToSupersedeLunchQuestionsResult(data: any) {
  const result: SupersedeLunchQuestionsResult = {
    id: data[0],
  };
  return result;
}
