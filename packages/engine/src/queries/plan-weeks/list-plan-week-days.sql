SELECT week_id, day, free, budget_use FROM plan_week_days WHERE user_id = :user_id AND week_id = :week_id ORDER BY day
