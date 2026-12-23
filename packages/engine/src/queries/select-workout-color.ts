import type { Database } from "better-sqlite3";

export type SelectWorkoutColorParams = {
  user_id: number;
};

export type SelectWorkoutColorResult = {
  workout_color: string | null;
};

export function selectWorkoutColor(
  db: Database,
  params: SelectWorkoutColorParams,
): SelectWorkoutColorResult[] {
  const sql = `
	SELECT workout_color FROM users WHERE id = ?;
	
	`;
  const rows = db.prepare(sql).raw(true).all([params.user_id]);

  return rows.map((data) => mapArrayToSelectWorkoutColorResult(data));
}

function mapArrayToSelectWorkoutColorResult(data: any) {
  const result: SelectWorkoutColorResult = {
    workout_color: data[0],
  };
  return result;
}
