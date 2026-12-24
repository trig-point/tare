import type { Database } from "better-sqlite3";

export type SelectIntakeToppingChangeParams = {
  user_id: number;
  intake_id: number;
};

export type SelectIntakeToppingChangeResult = {
  kcal: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  kcal_low: number | null;
  kcal_high: number | null;
  provenance: string;
  source: string;
};

export function selectIntakeToppingChange(
  db: Database,
  params: SelectIntakeToppingChangeParams,
): SelectIntakeToppingChangeResult | null {
  const sql = `
	SELECT kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high, provenance, source
	FROM intake_topping_changes
	WHERE user_id = ? AND intake_id = ? LIMIT 1;
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id, params.intake_id]);

  return res ? mapArrayToSelectIntakeToppingChangeResult(res) : null;
}

function mapArrayToSelectIntakeToppingChangeResult(data: any) {
  const result: SelectIntakeToppingChangeResult = {
    kcal: data[0],
    protein_g: data[1],
    carbs_g: data[2],
    fat_g: data[3],
    fiber_g: data[4],
    kcal_low: data[5],
    kcal_high: data[6],
    provenance: data[7],
    source: data[8],
  };
  return result;
}
