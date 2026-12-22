SELECT medications.id AS medication_id, foods.id AS food_id, foods.source_food_id, foods.name, foods.kcal, foods.protein_g
FROM medications
JOIN foods ON foods.id = medications.next_day_food_id AND foods.user_id = :user_id
WHERE NOT EXISTS (
  SELECT 1 FROM regular_meals
  WHERE regular_meals.user_id = :user_id AND regular_meals.food_id = foods.id
    AND regular_meals.archived_at IS NOT NULL
)
ORDER BY medications.id;
