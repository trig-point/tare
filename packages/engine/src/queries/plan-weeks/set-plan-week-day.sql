UPDATE plan_week_days
SET free = :free, budget_use = :budget_use, lunch_payer_id = :lunch_payer_id, lunch_start_minute = :lunch_start_minute, lunch_end_minute = :lunch_end_minute, lunch_estimate_cents = :lunch_estimate_cents
WHERE user_id = :user_id AND week_id = :week_id AND day = :day
