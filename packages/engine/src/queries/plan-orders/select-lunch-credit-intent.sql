SELECT id FROM plan_order_intents
WHERE user_id = :user_id AND day = :day AND purpose = 'lunch' AND state NOT IN ('failed', 'cancelled')
ORDER BY state = 'placed', id DESC LIMIT 1
