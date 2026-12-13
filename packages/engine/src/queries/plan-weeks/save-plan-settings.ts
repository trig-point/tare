import type { Database } from "better-sqlite3";

export type SavePlanSettingsParams = {
  user_id: number | null;
  protein_floor_g: number | null;
  kcal_ceiling: number | null;
  prep_weekday: number;
  pending_prep_weekday: number | null;
  keep_days: number;
  free_days_per_week: number;
  graduation_count: number;
};

export type SavePlanSettingsResult = {
  changes: number;
  lastInsertRowid: number;
};

export function savePlanSettings(
  db: Database,
  params: SavePlanSettingsParams,
): SavePlanSettingsResult {
  const sql = `
	INSERT INTO plan_settings (user_id, protein_floor_g, kcal_ceiling, prep_weekday, pending_prep_weekday, keep_days, free_days_per_week, graduation_count)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT (user_id) DO UPDATE SET
	  protein_floor_g = excluded.protein_floor_g,
	  kcal_ceiling = excluded.kcal_ceiling,
	  prep_weekday = excluded.prep_weekday,
	  pending_prep_weekday = excluded.pending_prep_weekday,
	  keep_days = excluded.keep_days,
	  free_days_per_week = excluded.free_days_per_week,
	  graduation_count = excluded.graduation_count
	
	`;
  return db
    .prepare(sql)
    .run([
      params.user_id,
      params.protein_floor_g,
      params.kcal_ceiling,
      params.prep_weekday,
      params.pending_prep_weekday,
      params.keep_days,
      params.free_days_per_week,
      params.graduation_count,
    ]) as SavePlanSettingsResult;
}
