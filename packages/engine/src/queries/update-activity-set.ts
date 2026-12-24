import type { Database } from "better-sqlite3";

export type UpdateActivitySetData = {
  reps: number | null;
  load_kg: number | null;
  load_unit: string | null;
  rir_low: number | null;
  rir_high: number | null;
};

export type UpdateActivitySetParams = {
  user_id: number;
  session_id: number;
  client_set_id: string;
};

export type UpdateActivitySetResult = {
  changes: number;
};

export function updateActivitySet(
  db: Database,
  data: UpdateActivitySetData,
  params: UpdateActivitySetParams,
): UpdateActivitySetResult {
  const sql = `
	UPDATE activity_sets SET reps = ?, load_kg = ?, load_unit = ?, rir_low = ?, rir_high = ?
	WHERE user_id = ? AND session_id = ? AND client_set_id = ?;
	
	`;
  return db
    .prepare(sql)
    .run([
      data.reps,
      data.load_kg,
      data.load_unit,
      data.rir_low,
      data.rir_high,
      params.user_id,
      params.session_id,
      params.client_set_id,
    ]) as UpdateActivitySetResult;
}
