SELECT restaurant.name AS restaurant_name, item.name AS item_name,
  variant.kcal, variant.kcal_low, variant.kcal_high,
  variant.protein_g, variant.carbs_g, variant.fat_g, variant.provenance
FROM plan_order_carts cart
JOIN restaurant_items item ON item.user_id = cart.user_id AND item.id = cart.restaurant_item_id
JOIN restaurants restaurant ON restaurant.user_id = item.user_id AND restaurant.id = item.restaurant_id
JOIN restaurant_item_variants variant ON variant.user_id = cart.user_id
  AND variant.item_id = cart.restaurant_item_id AND variant.variant = cart.restaurant_variant
WHERE cart.user_id = :user_id AND cart.id = :cart_id
