import type { Database } from "better-sqlite3";

export type SelectIntakeRangeParams = {
  user_id: number;
  from: string;
  to: string;
};

export type SelectIntakeRangeResult = {
  day: string;
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
};

export function selectIntakeRange(
  db: Database,
  params: SelectIntakeRangeParams,
): SelectIntakeRangeResult[] {
  const sql = `
	SELECT day, kcal, protein_g, carbs_g, fat_g, fiber_g FROM intake_entries
	WHERE user_id = ? AND day BETWEEN ? AND ?
	ORDER BY day, eaten_at, id;
	
	`;
  const rows = db
    .prepare(sql)
    .raw(true)
    .all([params.user_id, params.from, params.to]);

  return rows.map((data) => mapArrayToSelectIntakeRangeResult(data));
}

function mapArrayToSelectIntakeRangeResult(data: any) {
  const result: SelectIntakeRangeResult = {
    day: data[0],
    kcal: data[1],
    protein_g: data[2],
    carbs_g: data[3],
    fat_g: data[4],
    fiber_g: data[5],
  };
  return result;
}
