SELECT user_id, protein_floor_g, kcal_ceiling, prep_weekday, pending_prep_weekday, keep_days, free_days_per_week, graduation_count
FROM plan_settings WHERE user_id = :user_id
