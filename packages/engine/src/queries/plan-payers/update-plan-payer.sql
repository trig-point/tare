UPDATE plan_payers
SET name = :name, daily_cents = :daily_cents, weekday_mask = :weekday_mask, delivery = :delivery, groceries = :groceries, lunch = :lunch
WHERE user_id = :user_id AND id = :id
