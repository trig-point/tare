SELECT name, kcal, protein_g, carbs_g, fat_g FROM restaurant_variant_toppings
WHERE user_id = :user_id AND item_id = :item_id AND variant = :variant AND on_by_default = 1
ORDER BY name;
