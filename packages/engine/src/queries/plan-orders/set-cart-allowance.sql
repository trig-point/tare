UPDATE plan_order_carts SET approved_out_of_pocket_cents = :approved_out_of_pocket_cents
WHERE user_id = :user_id AND intent_id = :intent_id AND id = :id AND cleared_at IS NULL
