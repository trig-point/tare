UPDATE foods SET name = :name,
  kcal = :kcal, protein_g = :protein_g, carbs_g = :carbs_g, fat_g = :fat_g, fiber_g = :fiber_g,
  kcal_low = :kcal_low, kcal_high = :kcal_high, provenance = :provenance, source = :source,
  restaurant = :restaurant
WHERE user_id = :user_id AND id = :id RETURNING id, name, serving_size, serving_unit, kcal, protein_g, carbs_g, fat_g,
  fiber_g, kcal_low, kcal_high, provenance, source, source_food_id, restaurant;
