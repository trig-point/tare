SELECT kcal, kcal_low, kcal_high, protein_g, carbs_g, fat_g, fiber_g, provenance, source_note
FROM restaurant_item_variants
WHERE user_id = :user_id AND item_id = :item_id AND variant = :variant LIMIT 1;
