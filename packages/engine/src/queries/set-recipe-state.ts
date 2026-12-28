import type { Database } from "better-sqlite3";

export type SetRecipeStateData = {
  state: string;
  dropped_from: string | null;
  now: string;
};

export type SetRecipeStateParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type SetRecipeStateResult = {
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

export function setRecipeState(
  db: Database,
  data: SetRecipeStateData,
  params: SetRecipeStateParams,
): SetRecipeStateResult[] {
  const sql = `
	UPDATE recipes SET state = ?, dropped_from = ?, revision = revision + 1, updated_at = ?
	WHERE user_id = ? AND id = ? AND revision = ? RETURNING *;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      data.state,
      data.dropped_from,
      data.now,
      params.user_id,
      params.id,
      params.revision,
    ]);

  return rows.map((data) => mapArrayToSetRecipeStateResult(data));
}

function mapArrayToSetRecipeStateResult(data: any) {
  const result: SetRecipeStateResult = {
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
