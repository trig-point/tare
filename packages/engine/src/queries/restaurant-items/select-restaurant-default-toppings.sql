SELECT topping.item_id, topping.variant, topping.name, topping.kcal
FROM restaurant_variant_toppings topping
JOIN restaurant_item_variants variant
  ON variant.item_id = topping.item_id AND variant.variant = topping.variant
    AND variant.user_id = topping.user_id AND variant.gone_at IS NULL
WHERE topping.user_id = :user_id AND topping.on_by_default = 1
  AND topping.item_id IN (SELECT value FROM json_each(CAST(:item_ids AS TEXT)));
