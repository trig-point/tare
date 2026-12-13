import type { Database } from "better-sqlite3";

export type InsertRecipeParams = {
  user_id: number;
  name: string;
  slot: string;
  containers: number;
  state: string;
  grocy_recipe_id: number | null;
  now: string;
};

export type InsertRecipeResult = {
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
};

export function insertRecipe(
  db: Database,
  params: InsertRecipeParams,
): InsertRecipeResult | null {
  const sql = `
	INSERT INTO recipes (user_id, name, slot, containers, state, grocy_recipe_id, created_at, updated_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.user_id,
      params.name,
      params.slot,
      params.containers,
      params.state,
      params.grocy_recipe_id,
      params.now,
      params.now,
    ]);

  return res ? mapArrayToInsertRecipeResult(res) : null;
}

function mapArrayToInsertRecipeResult(data: any) {
  const result: InsertRecipeResult = {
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
  };
  return result;
}
