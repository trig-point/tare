import type { Database } from "better-sqlite3";

export type DeleteRecipeInputsParams = {
  user_id: number;
  recipe_id: number;
};

export type DeleteRecipeInputsResult = {
  changes: number;
};

export function deleteRecipeInputs(
  db: Database,
  params: DeleteRecipeInputsParams,
): DeleteRecipeInputsResult {
  const sql = `
	DELETE FROM recipe_inputs WHERE user_id = ? AND recipe_id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([params.user_id, params.recipe_id]) as DeleteRecipeInputsResult;
}
