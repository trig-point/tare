import type { Database } from "better-sqlite3";

export type SupersedeRecipeQuestionsData = {
  now: string | null;
};

export type SupersedeRecipeQuestionsParams = {
  user_id: number;
  subject_ref: string;
};

export type SupersedeRecipeQuestionsResult = {
  id: number;
};

export function supersedeRecipeQuestions(
  db: Database,
  data: SupersedeRecipeQuestionsData,
  params: SupersedeRecipeQuestionsParams,
): SupersedeRecipeQuestionsResult[] {
  const sql = `
	UPDATE questions SET status = 'answered', answer = NULL, answered_at = ?
	WHERE user_id = ? AND subject_ref = ? AND status = 'open'
	  AND kind IN ('recipe_draft', 'recipe_joined')
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.now, params.user_id, params.subject_ref]);

  return rows.map((data) => mapArrayToSupersedeRecipeQuestionsResult(data));
}

function mapArrayToSupersedeRecipeQuestionsResult(data: any) {
  const result: SupersedeRecipeQuestionsResult = {
    id: data[0],
  };
  return result;
}
