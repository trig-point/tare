SELECT day, kcal, protein_g, carbs_g, fat_g, fiber_g FROM intake_entries
WHERE user_id = :user_id AND day BETWEEN :from AND :to
ORDER BY day, eaten_at, id;
