SELECT activity_sessions.id, activity_sessions.day
FROM activity_sessions JOIN activity_sets
  ON activity_sets.user_id = activity_sessions.user_id AND activity_sets.session_id = activity_sessions.id
WHERE activity_sessions.user_id = :user_id AND activity_sessions.day < :before_day
  AND lower(activity_sets.exercise) = lower(:exercise) AND activity_sets.set_type != 'warmup'
ORDER BY activity_sessions.day DESC, activity_sessions.started_at DESC, activity_sessions.id DESC LIMIT 1;
