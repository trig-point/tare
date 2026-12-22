import type { Database } from "better-sqlite3";

export type InsertMedicationParams = {
  name: string;
  active: number;
  late_after_minutes: number;
  water_ml: number | null;
  generated_until: string;
  next_day_food_id: number | null;
};

export type InsertMedicationResult = {
  id: number;
  name: string;
  active: number;
  late_after_minutes: number;
  generated_until: string;
  water_ml: number | null;
  next_day_food_id: number | null;
};

export function insertMedication(
  db: Database,
  params: InsertMedicationParams,
): InsertMedicationResult | null {
  const sql = `
	INSERT INTO medications (name, active, late_after_minutes, water_ml, generated_until, next_day_food_id)
	VALUES (?, ?, ?, ?, ?, ?)
	RETURNING *
	
	`;
  const res = db
    .prepare(sql)
    .raw(true)
    .get([
      params.name,
      params.active,
      params.late_after_minutes,
      params.water_ml,
      params.generated_until,
      params.next_day_food_id,
    ]);

  return res ? mapArrayToInsertMedicationResult(res) : null;
}

function mapArrayToInsertMedicationResult(data: any) {
  const result: InsertMedicationResult = {
    id: data[0],
    name: data[1],
    active: data[2],
    late_after_minutes: data[3],
    generated_until: data[4],
    water_ml: data[5],
    next_day_food_id: data[6],
  };
  return result;
}
