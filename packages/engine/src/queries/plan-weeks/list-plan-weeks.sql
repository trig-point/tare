SELECT id, user_id, start_day, state, change_note, revision, created_at
FROM plan_weeks WHERE user_id = :user_id AND start_day >= :first_open_start ORDER BY start_day
