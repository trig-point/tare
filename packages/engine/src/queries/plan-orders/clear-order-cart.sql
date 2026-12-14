UPDATE plan_order_carts SET cleared_at = :cleared_at
WHERE user_id = :user_id AND intent_id = :intent_id AND cleared_at IS NULL
