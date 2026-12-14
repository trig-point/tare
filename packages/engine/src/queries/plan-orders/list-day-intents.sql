SELECT id, week_id, day, purpose, payer_id, start_minute, end_minute, estimate_cents, state
FROM plan_order_intents
WHERE user_id = :user_id AND day = :day AND state IN ('approved', 'claimable')
ORDER BY start_minute, id
