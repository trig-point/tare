SELECT name, quantity, reason
FROM plan_order_cart_unmatched WHERE user_id = :user_id AND cart_id = :cart_id ORDER BY position
