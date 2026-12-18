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

-- Same values as a food log_food saves for an ad hoc entry sent with no serving.
INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high, provenance, source)
SELECT user_id, trim(name, char(32, 9, 10, 13)), 1, 'serving', kcal, protein_g, carbs_g, fat_g, fiber_g, kcal_low, kcal_high,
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
    SELECT 1 FROM foods
    WHERE foods.user_id = backfill.user_id AND fold_name(foods.name) = backfill.folded_name
  )
)
WHERE recency = 1
ORDER BY id;

UPDATE intake_entries
SET food_id = (
  SELECT min(foods.id) FROM foods
  JOIN backfill_entries AS backfill ON backfill.id = intake_entries.id
  WHERE foods.user_id = backfill.user_id AND fold_name(foods.name) = backfill.folded_name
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

DROP TABLE backfill_days;
DROP TABLE backfill_entries;
