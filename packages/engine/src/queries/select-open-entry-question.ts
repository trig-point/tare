import type { Database } from "better-sqlite3";

export type SelectOpenEntryQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectOpenEntryQuestionResult = {
  id: number;
  answer_schema: string;
};

export function selectOpenEntryQuestion(
  db: Database,
  params: SelectOpenEntryQuestionParams,
): SelectOpenEntryQuestionResult | null {
  const sql = `
	SELECT id, answer_schema FROM questions
	WHERE user_id = ? AND kind = 'entry_nutrition'
	  AND subject_ref = ? AND status = 'open'
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectOpenEntryQuestionResult(res) : null;
}

function mapArrayToSelectOpenEntryQuestionResult(data: any) {
  const result: SelectOpenEntryQuestionResult = {
    id: data[0],
    answer_schema: data[1],
  };
  return result;
}
