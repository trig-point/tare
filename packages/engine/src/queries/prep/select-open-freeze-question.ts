import type { Database } from "better-sqlite3";

export type SelectOpenFreezeQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectOpenFreezeQuestionResult = {
  id: number;
};

export function selectOpenFreezeQuestion(
  db: Database,
  params: SelectOpenFreezeQuestionParams,
): SelectOpenFreezeQuestionResult | null {
  const sql = `
	SELECT id FROM questions
	WHERE user_id = ? AND kind = 'freeze_container' AND subject_ref = ? AND status = 'open'
	ORDER BY id LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectOpenFreezeQuestionResult(res) : null;
}

function mapArrayToSelectOpenFreezeQuestionResult(data: any) {
  const result: SelectOpenFreezeQuestionResult = {
    id: data[0],
  };
  return result;
}
