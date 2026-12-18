SELECT id, user_id, start_day, state, change_note, revision, submitted_revision, created_at
FROM plan_weeks WHERE user_id = :user_id AND start_day = :start_day
