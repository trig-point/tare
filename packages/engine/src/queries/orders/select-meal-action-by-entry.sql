SELECT mutation_id, order_meal_id FROM meal_actions
WHERE user_id = :user_id AND intake_entry_id = :intake_entry_id
  AND mutation_id = :mutation_id AND order_meal_id IS NOT NULL LIMIT 1;
