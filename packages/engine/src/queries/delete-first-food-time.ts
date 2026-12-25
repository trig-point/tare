import type { Database } from "better-sqlite3";

export type DeleteFirstFoodTimeParams = {
  user_id: number;
  day: string;
  created_at: string;
};

export type DeleteFirstFoodTimeResult = {
  changes: number;
};

export function deleteFirstFoodTime(
  db: Database,
  params: DeleteFirstFoodTimeParams,
): DeleteFirstFoodTimeResult {
  const sql = `
	DELETE FROM first_food_times WHERE user_id = ? AND day = ? AND created_at = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.day,
      params.created_at,
    ]) as DeleteFirstFoodTimeResult;
}
