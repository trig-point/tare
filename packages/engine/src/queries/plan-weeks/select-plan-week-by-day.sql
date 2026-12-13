SELECT week.id, week.user_id, week.start_day, week.state, week.change_note, week.revision, week.created_at
FROM plan_weeks week JOIN plan_week_days day ON day.user_id = week.user_id AND day.week_id = week.id
WHERE day.user_id = :user_id AND day.day = :day
