UPDATE plan_order_intents
SET state = :state, changed_after_approval = :changed_after_approval, cancelled_at = :cancelled_at
WHERE user_id = :user_id AND id = :id
