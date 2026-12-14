INSERT INTO plan_order_intents (user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, changed_after_approval, created_at)
VALUES (:user_id, :week_id, :day, :purpose, :payer_id, :start_minute, :end_minute, :estimate_cents, :state, :changed_after_approval, :created_at)
RETURNING id
