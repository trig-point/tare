import type { Database } from "better-sqlite3";

export type ListRecipeInputsParams = {
  user_id: number;
};

export type ListRecipeInputsResult = {
  user_id: number;
  recipe_id: number;
  position: number;
  food_id: number | null;
  source_food_id: number | null;
  grams: number | null;
  servings: number | null;
  note: string | null;
};

export function listRecipeInputs(
  db: Database,
  params: ListRecipeInputsParams,
): ListRecipeInputsResult[] {
  const sql = `
	SELECT * FROM recipe_inputs WHERE user_id = ? ORDER BY recipe_id, position;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListRecipeInputsResult(data));
}

function mapArrayToListRecipeInputsResult(data: any) {
  const result: ListRecipeInputsResult = {
    user_id: data[0],
    recipe_id: data[1],
    position: data[2],
    food_id: data[3],
    source_food_id: data[4],
    grams: data[5],
    servings: data[6],
    note: data[7],
  };
  return result;
}
