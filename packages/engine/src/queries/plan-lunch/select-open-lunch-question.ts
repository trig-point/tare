import type { Database } from "better-sqlite3";

export type SelectOpenLunchQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectOpenLunchQuestionResult = {
  id: number;
  user_id: number;
  kind: string;
  subject_ref: string;
  prompt: string;
  answer_schema: string;
  status: string;
  answer: string | null;
  created_at: string;
  answered_at: string | null;
};

export function selectOpenLunchQuestion(
  db: Database,
  params: SelectOpenLunchQuestionParams,
): SelectOpenLunchQuestionResult | null {
  const sql = `
	SELECT id, user_id, kind, subject_ref, prompt, answer_schema, status, answer, created_at, answered_at FROM questions
	WHERE user_id = ? AND kind = 'order_lunch_today' AND subject_ref = ? AND status = 'open'
	ORDER BY id LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectOpenLunchQuestionResult(res) : null;
}

function mapArrayToSelectOpenLunchQuestionResult(data: any) {
  const result: SelectOpenLunchQuestionResult = {
    id: data[0],
    user_id: data[1],
    kind: data[2],
    subject_ref: data[3],
    prompt: data[4],
    answer_schema: data[5],
    status: data[6],
    answer: data[7],
    created_at: data[8],
    answered_at: data[9],
  };
  return result;
}
