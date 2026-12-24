SELECT user_id, protein_floor_g, kcal_ceiling, prep_weekday, pending_prep_weekday, keep_days, free_days_per_week, graduation_count, overage_cap_cents, weather_extra_cents, auto_order
FROM plan_settings WHERE user_id = :user_id
