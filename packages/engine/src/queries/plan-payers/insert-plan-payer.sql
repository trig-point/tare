INSERT INTO plan_payers (user_id, name, daily_cents, weekday_mask, delivery, groceries, lunch)
VALUES (:user_id, :name, :daily_cents, :weekday_mask, :delivery, :groceries, :lunch)
RETURNING id
