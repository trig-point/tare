import type { Database } from "better-sqlite3";

export type SelectOpenRecipeQuestionParams = {
  user_id: number;
  subject_ref: string;
};

export type SelectOpenRecipeQuestionResult = {
  id: number;
  answer_schema: string;
};

export function selectOpenRecipeQuestion(
  db: Database,
  params: SelectOpenRecipeQuestionParams,
): SelectOpenRecipeQuestionResult | null {
  const sql = `
	SELECT id, answer_schema FROM questions
	WHERE user_id = ? AND subject_ref = ? AND status = 'open'
	  AND kind IN ('recipe_draft', 'recipe_joined')
	LIMIT 1;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([params.user_id, params.subject_ref]);

  return res ? mapArrayToSelectOpenRecipeQuestionResult(res) : null;
}

function mapArrayToSelectOpenRecipeQuestionResult(data: any) {
  const result: SelectOpenRecipeQuestionResult = {
    id: data[0],
    answer_schema: data[1],
  };
  return result;
}
