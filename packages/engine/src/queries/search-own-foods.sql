SELECT id, name, serving_size, serving_unit, kcal, protein_g, restaurant, kcal_low, kcal_high FROM foods
WHERE user_id = :user_id
AND NOT EXISTS (
  SELECT 1 FROM json_each(CAST(:words AS TEXT)) AS word
  WHERE foods.name NOT LIKE '%' || word.value || '%' ESCAPE '!'
)
AND NOT EXISTS (
  SELECT 1 FROM regular_meals
  WHERE regular_meals.user_id = foods.user_id AND regular_meals.food_id = foods.id
    AND regular_meals.archived_at IS NOT NULL
)
ORDER BY
  -- Exact and whole-phrase matches rank first, so the 20-row limit drops looser ones.
  CASE
    WHEN name LIKE :phrase ESCAPE '!' THEN 0
    WHEN name LIKE '%' || :phrase || '%' ESCAPE '!' THEN 1
    ELSE 2
  END,
  name, id
LIMIT 20;
