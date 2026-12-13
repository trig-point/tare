UPDATE plan_week_days SET free = :free, budget_use = :budget_use
WHERE user_id = :user_id AND week_id = :week_id AND day = :day
