import type { Database } from "better-sqlite3";

export type UpdateWorkoutColorData = {
  workout_color: string | null;
};

export type UpdateWorkoutColorParams = {
  user_id: number;
};

export type UpdateWorkoutColorResult = {
  workout_color: string | null;
};

export function updateWorkoutColor(
  db: Database,
  data: UpdateWorkoutColorData,
  params: UpdateWorkoutColorParams,
): UpdateWorkoutColorResult[] {
  const sql = `
	UPDATE users SET workout_color = ? WHERE id = ?
	RETURNING workout_color;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([data.workout_color, params.user_id]);

  return rows.map((data) => mapArrayToUpdateWorkoutColorResult(data));
}

function mapArrayToUpdateWorkoutColorResult(data: any) {
  const result: UpdateWorkoutColorResult = {
    workout_color: data[0],
  };
  return result;
}
