SELECT day, lunch_payer_id, lunch_start_minute, lunch_end_minute
FROM plan_week_days
WHERE user_id = :user_id AND lunch_payer_id IS NOT NULL AND day >= :first_day
