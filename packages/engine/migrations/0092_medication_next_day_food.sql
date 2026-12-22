-- The saved food Today suggests the day after a taken dose.
ALTER TABLE medications ADD COLUMN next_day_food_id INTEGER REFERENCES foods (id) ON DELETE SET NULL;
