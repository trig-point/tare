SELECT coalesce(sum(estimate_cents), 0) AS total
FROM plan_order_intents
WHERE user_id = :user_id AND payer_id = :payer_id AND day = :day
  AND state NOT IN ('cancelled', 'failed') AND id <> :except_id
