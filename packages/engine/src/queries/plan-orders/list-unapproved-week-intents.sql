SELECT id, user_id, state, changed_after_approval FROM plan_order_intents
WHERE user_id = :user_id AND week_id = :week_id AND state = 'unapproved'
ORDER BY id
