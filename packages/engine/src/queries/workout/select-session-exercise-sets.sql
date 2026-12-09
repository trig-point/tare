SELECT reps, load_kg, load_unit FROM activity_sets
WHERE user_id = :user_id AND session_id = :session_id AND lower(exercise) = lower(:exercise) AND set_type != 'warmup'
ORDER BY set_index;
