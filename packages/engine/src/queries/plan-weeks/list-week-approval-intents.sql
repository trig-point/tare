SELECT intent_id FROM plan_week_approval_intents
WHERE user_id = :user_id AND approval_id = :approval_id
ORDER BY intent_id
