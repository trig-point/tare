SELECT id, day FROM plan_order_intents
WHERE user_id = :user_id AND purpose = 'groceries' AND state = 'placed'
  AND day >= :first_day AND day < :prep_day
ORDER BY day, id
