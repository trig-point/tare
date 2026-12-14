import type { Database } from "better-sqlite3";

export type ListOpenFreezeQuestionsParams = {
  user_id: number;
};

export type ListOpenFreezeQuestionsResult = {
  id: number;
  subject_ref: string;
};

export function listOpenFreezeQuestions(
  db: Database,
  params: ListOpenFreezeQuestionsParams,
): ListOpenFreezeQuestionsResult[] {
  const sql = `
	SELECT id, subject_ref FROM questions
	WHERE user_id = ? AND kind = 'freeze_container' AND status = 'open'
	ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListOpenFreezeQuestionsResult(data));
}

function mapArrayToListOpenFreezeQuestionsResult(data: any) {
  const result: ListOpenFreezeQuestionsResult = {
    id: data[0],
    subject_ref: data[1],
  };
  return result;
}
