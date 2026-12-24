import type { Database } from "better-sqlite3";

export type SelectPlanSettingsParams = {
  user_id: number;
};

export type SelectPlanSettingsResult = {
  user_id: number;
  protein_floor_g: number | null;
  kcal_ceiling: number | null;
  prep_weekday: number;
  pending_prep_weekday: number | null;
  keep_days: number;
  free_days_per_week: number;
  graduation_count: number;
  overage_cap_cents: number;
  weather_extra_cents: number;
  auto_order: number;
};

export function selectPlanSettings(
  db: Database,
  params: SelectPlanSettingsParams,
): SelectPlanSettingsResult | null {
  const sql = `
	SELECT user_id, protein_floor_g, kcal_ceiling, prep_weekday, pending_prep_weekday, keep_days, free_days_per_week, graduation_count, overage_cap_cents, weather_extra_cents, auto_order
	FROM plan_settings WHERE user_id = ?
	
	`;
  const res = db.prepare(sql).raw(true).get([params.user_id]);

  return res ? mapArrayToSelectPlanSettingsResult(res) : null;
}

function mapArrayToSelectPlanSettingsResult(data: any) {
  const result: SelectPlanSettingsResult = {
    user_id: data[0],
    protein_floor_g: data[1],
    kcal_ceiling: data[2],
    prep_weekday: data[3],
    pending_prep_weekday: data[4],
    keep_days: data[5],
    free_days_per_week: data[6],
    graduation_count: data[7],
    overage_cap_cents: data[8],
    weather_extra_cents: data[9],
    auto_order: data[10],
  };
  return result;
}
