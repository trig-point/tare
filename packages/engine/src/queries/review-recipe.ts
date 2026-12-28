import type { Database } from "better-sqlite3";

export type ReviewRecipeData = {
  state: string;
  change_note: string | null;
  now: string;
};

export type ReviewRecipeParams = {
  user_id: number;
  id: number;
  revision: number;
};

export type ReviewRecipeResult = {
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

export function reviewRecipe(
  db: Database,
  data: ReviewRecipeData,
  params: ReviewRecipeParams,
): ReviewRecipeResult[] {
  const sql = `
	UPDATE recipes SET state = ?, change_note = ?, updated_at = ?
	WHERE user_id = ? AND id = ? AND revision = ? AND state = 'draft' RETURNING *;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([
      data.state,
      data.change_note,
      data.now,
      params.user_id,
      params.id,
      params.revision,
    ]);

  return rows.map((data) => mapArrayToReviewRecipeResult(data));
}

function mapArrayToReviewRecipeResult(data: any) {
  const result: ReviewRecipeResult = {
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
