INSERT INTO medications (name, active, late_after_minutes, water_ml, generated_until, next_day_food_id)
VALUES (:name, :active, :late_after_minutes, :water_ml, :generated_until, :next_day_food_id)
RETURNING *
