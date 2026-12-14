SELECT day.week_id, day.day, day.free, day.budget_use
FROM plan_week_days day
JOIN plan_weeks week ON week.user_id = day.user_id AND week.id = day.week_id
WHERE day.user_id = :user_id AND day.day >= :first_day AND day.day <= :last_day
  AND day.free = 0 AND week.start_day >= :first_open_start
ORDER BY day.day
