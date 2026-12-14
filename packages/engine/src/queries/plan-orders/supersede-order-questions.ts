import type { Database } from "better-sqlite3";

export type SupersedeOrderQuestionsData = {
  now: string | null;
};

export type SupersedeOrderQuestionsParams = {
  user_id: number;
  subject_ref: string;
  except_id: number;
};

export type SupersedeOrderQuestionsResult = {
  id: number;
};

export function supersedeOrderQuestions(
  db: Database,
  data: SupersedeOrderQuestionsData,
  params: SupersedeOrderQuestionsParams,
): SupersedeOrderQuestionsResult[] {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND subject_ref = ? AND status = 'open'
	  AND kind IN ('confirm_order', 'order_over_limit', 'order_uncertain')
	  AND id IS NOT ?
	RETURNING id
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.subject_ref, params.except_id]);

  return rows.map((data) => mapArrayToSupersedeOrderQuestionsResult(data));
}

function mapArrayToSupersedeOrderQuestionsResult(data: any) {
  const result: SupersedeOrderQuestionsResult = {
    id: data[0],
  };
  return result;
}
