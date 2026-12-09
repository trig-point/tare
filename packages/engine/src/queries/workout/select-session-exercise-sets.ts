import type { Database } from "better-sqlite3";

export type SelectSessionExerciseSetsParams = {
  user_id: number;
  session_id: number;
  exercise: string;
};

export type SelectSessionExerciseSetsResult = {
  reps: number | null;
  load_kg: number | null;
  load_unit: string | null;
};

export function selectSessionExerciseSets(
  db: Database,
  params: SelectSessionExerciseSetsParams,
): SelectSessionExerciseSetsResult[] {
  const sql = `
	SELECT reps, load_kg, load_unit FROM activity_sets
	WHERE user_id = ? AND session_id = ? AND lower(exercise) = lower(?) AND set_type != 'warmup'
	ORDER BY set_index;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.session_id, params.exercise]);

  return rows.map((data) => mapArrayToSelectSessionExerciseSetsResult(data));
}

function mapArrayToSelectSessionExerciseSetsResult(data: any) {
  const result: SelectSessionExerciseSetsResult = {
    reps: data[0],
    load_kg: data[1],
    load_unit: data[2],
  };
  return result;
}
