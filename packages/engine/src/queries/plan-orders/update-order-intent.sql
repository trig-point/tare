UPDATE plan_order_intents
SET payer_id = :payer_id, start_minute = :start_minute, end_minute = :end_minute, estimate_cents = :estimate_cents
WHERE user_id = :user_id AND id = :id
