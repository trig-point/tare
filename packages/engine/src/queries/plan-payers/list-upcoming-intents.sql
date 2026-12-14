SELECT payer_id, day, purpose, start_minute, end_minute, estimate_cents, state
FROM plan_order_intents
WHERE user_id = :user_id AND day >= :first_day AND state NOT IN ('cancelled', 'failed')
