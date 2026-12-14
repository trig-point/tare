SELECT id, user_id, state, changed_after_approval FROM plan_order_intents
WHERE user_id = :user_id AND day = :day AND purpose = 'lunch'
ORDER BY id
