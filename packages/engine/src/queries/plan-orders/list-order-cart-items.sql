SELECT position, name, quantity, price_cents
FROM plan_order_cart_items WHERE user_id = :user_id AND cart_id = :cart_id ORDER BY position
