INSERT INTO plan_settings (user_id, protein_floor_g, kcal_ceiling, prep_weekday, pending_prep_weekday, keep_days, free_days_per_week, graduation_count, overage_cap_cents, weather_extra_cents)
VALUES (:user_id, :protein_floor_g, :kcal_ceiling, :prep_weekday, :pending_prep_weekday, :keep_days, :free_days_per_week, :graduation_count, :overage_cap_cents, :weather_extra_cents)
ON CONFLICT (user_id) DO UPDATE SET
  protein_floor_g = excluded.protein_floor_g,
  kcal_ceiling = excluded.kcal_ceiling,
  prep_weekday = excluded.prep_weekday,
  pending_prep_weekday = excluded.pending_prep_weekday,
  keep_days = excluded.keep_days,
  free_days_per_week = excluded.free_days_per_week,
  graduation_count = excluded.graduation_count,
  overage_cap_cents = excluded.overage_cap_cents,
  weather_extra_cents = excluded.weather_extra_cents
