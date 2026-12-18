-- Entries logged before one-off foods were saved have no food, so food search cannot find them.
CREATE TEMP TABLE backfill_entries AS
SELECT user_id, id, day, fold_name(name) AS folded_name
FROM intake_entries
WHERE food_id IS NULL AND source_food_id IS NULL AND name IS NOT NULL
  AND fold_name(name) <> '';

-- Linking an entry fires the day sign-off reset trigger, so keep each touched day's state to restore.
CREATE TEMP TABLE backfill_days AS
SELECT touched.user_id, touched.day, days.signed_off_at, days.day IS NOT NULL AS had_row
FROM (SELECT DISTINCT user_id, day FROM backfill_entries) AS touched
LEFT JOIN days ON days.user_id = touched.user_id AND days.day = touched.day;

-- Foods of archived regular meals are hidden from search and find_food, so they never count as a match.
CREATE TEMP VIEW backfill_visible_foods AS
SELECT user_id, id, fold_name(name) AS folded_name FROM foods
WHERE NOT EXISTS (
  SELECT 1 FROM regular_meals
  WHERE regular_meals.user_id = foods.user_id AND regular_meals.food_id = foods.id
    AND regular_meals.archived_at IS NOT NULL
);

-- Same values as a food log_food saves for an ad hoc entry sent with no serving.
INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high, provenance, source)
SELECT user_id, trim(
    name,
    char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
      8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
  ), 1, 'serving', kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high,
  CASE WHEN packaged_food = 1 THEN 'label' ELSE provenance END,
  coalesce(source, CASE WHEN packaged_food = 1 THEN 'Package label' END)
FROM (
  SELECT entry.*, row_number() OVER (
    PARTITION BY backfill.user_id, backfill.folded_name
    ORDER BY entry.eaten_at DESC, entry.id DESC
  ) AS recency
  FROM backfill_entries AS backfill
  JOIN intake_entries AS entry ON entry.id = backfill.id
  WHERE NOT EXISTS (
    SELECT 1 FROM backfill_visible_foods AS food
    WHERE food.user_id = backfill.user_id AND food.folded_name = backfill.folded_name
  )
)
WHERE recency = 1
ORDER BY id;

UPDATE intake_entries
SET food_id = (
  SELECT min(food.id) FROM backfill_visible_foods AS food
  JOIN backfill_entries AS backfill ON backfill.id = intake_entries.id
  WHERE food.user_id = backfill.user_id AND food.folded_name = backfill.folded_name
)
WHERE id IN (SELECT id FROM backfill_entries);

UPDATE days SET signed_off_at = backfill.signed_off_at
FROM backfill_days AS backfill
WHERE backfill.had_row AND days.user_id = backfill.user_id AND days.day = backfill.day;

DELETE FROM days
WHERE EXISTS (
  SELECT 1 FROM backfill_days AS backfill
  WHERE NOT backfill.had_row AND backfill.user_id = days.user_id AND backfill.day = days.day
);

DROP VIEW backfill_visible_foods;
DROP TABLE backfill_days;
DROP TABLE backfill_entries;
