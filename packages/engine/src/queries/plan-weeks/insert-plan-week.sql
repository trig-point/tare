INSERT INTO plan_weeks (user_id, start_day, created_at) VALUES (:user_id, :start_day, :created_at)
RETURNING id, user_id, start_day, state, change_note, revision, created_at
