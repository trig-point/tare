UPDATE activity_sets SET reps = :reps, load_kg = :load_kg, load_unit = :load_unit, rir_low = :rir_low, rir_high = :rir_high
WHERE user_id = :user_id AND session_id = :session_id AND client_set_id = :client_set_id;
