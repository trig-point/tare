SELECT variant.kcal, variant.protein_g
FROM plan_order_carts cart
JOIN restaurant_item_variants variant ON variant.user_id = cart.user_id
  AND variant.item_id = cart.restaurant_item_id AND variant.variant = cart.restaurant_variant
WHERE cart.user_id = :user_id AND cart.intent_id = :intent_id AND cart.cleared_at IS NULL
