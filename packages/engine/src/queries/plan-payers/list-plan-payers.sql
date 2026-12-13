SELECT id, name, daily_cents, weekday_mask, delivery, groceries, lunch
FROM plan_payers WHERE user_id = :user_id AND archived_at IS NULL ORDER BY name
