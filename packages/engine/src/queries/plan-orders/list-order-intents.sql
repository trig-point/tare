SELECT id, user_id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state, changed_after_approval, created_at, cancelled_at
FROM plan_order_intents WHERE user_id = :user_id AND week_id = :week_id ORDER BY day, id
