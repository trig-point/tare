import type { Database } from "better-sqlite3";

export type ListRecipesParams = {
  user_id: number;
};

export type ListRecipesResult = {
  id: number;
  user_id: number;
  name: string;
  slot: string;
  containers: number;
  state: string;
  dropped_from: string | null;
  revision: number;
  change_note: string | null;
  grocy_recipe_id: number | null;
  created_at: string;
  updated_at: string;
  source_url: string | null;
  source_name: string | null;
  source_changes: string | null;
  steps: string | null;
};

export function listRecipes(
  db: Database,
  params: ListRecipesParams,
): ListRecipesResult[] {
  const sql = `
	SELECT * FROM recipes WHERE user_id = ? ORDER BY id;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToListRecipesResult(data));
}

function mapArrayToListRecipesResult(data: any) {
  const result: ListRecipesResult = {
    id: data[0],
    user_id: data[1],
    name: data[2],
    slot: data[3],
    containers: data[4],
    state: data[5],
    dropped_from: data[6],
    revision: data[7],
    change_note: data[8],
    grocy_recipe_id: data[9],
    created_at: data[10],
    updated_at: data[11],
    source_url: data[12],
    source_name: data[13],
    source_changes: data[14],
    steps: data[15],
  };
  return result;
}
