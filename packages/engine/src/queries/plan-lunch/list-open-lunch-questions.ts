import type { Database } from "better-sqlite3";

export type ListOpenLunchQuestionsParams = {
  user_id: number;
};

export type ListOpenLunchQuestionsResult = {
  id: number;
  subject_ref: string;
};

export function listOpenLunchQuestions(
  db: Database,
  params: ListOpenLunchQuestionsParams,
): ListOpenLunchQuestionsResult[] {
  const sql = `
	SELECT id, subject_ref FROM questions
	WHERE user_id = ? AND kind = 'order_lunch_today' AND status = 'open'
	ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListOpenLunchQuestionsResult(data));
}

function mapArrayToListOpenLunchQuestionsResult(data: any) {
  const result: ListOpenLunchQuestionsResult = {
    id: data[0],
    subject_ref: data[1],
  };
  return result;
}
