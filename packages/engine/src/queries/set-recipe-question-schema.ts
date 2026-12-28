import type { Database } from "better-sqlite3";

export type SetRecipeQuestionSchemaData = {
  answer_schema: string;
};

export type SetRecipeQuestionSchemaParams = {
  user_id: number;
  id: number;
};

export type SetRecipeQuestionSchemaResult = {
  id: number;
};

export function setRecipeQuestionSchema(
  db: Database,
  data: SetRecipeQuestionSchemaData,
  params: SetRecipeQuestionSchemaParams,
): SetRecipeQuestionSchemaResult[] {
  const sql = `
	UPDATE questions SET answer_schema = ?
	WHERE user_id = ? AND id = ? AND status = 'open'
	RETURNING id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.answer_schema, params.user_id, params.id]);

  return rows.map((data) => mapArrayToSetRecipeQuestionSchemaResult(data));
}

function mapArrayToSetRecipeQuestionSchemaResult(data: any) {
  const result: SetRecipeQuestionSchemaResult = {
    id: data[0],
  };
  return result;
}
