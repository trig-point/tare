SELECT line.intent_id, line.position, line.name, line.quantity, line.estimate_cents, line.freshness, line.keep_days, line.freeze_on_arrival
FROM plan_order_lines line
JOIN plan_order_intents intent ON intent.user_id = line.user_id AND intent.id = line.intent_id
WHERE line.user_id = :user_id AND intent.week_id = :week_id
ORDER BY line.intent_id, line.position
