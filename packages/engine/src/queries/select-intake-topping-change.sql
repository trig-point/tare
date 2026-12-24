SELECT kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high, provenance, source
FROM intake_topping_changes
WHERE user_id = :user_id AND intake_id = :intake_id LIMIT 1;
