SELECT id, coach_proposal FROM activity_sessions
WHERE user_id = :user_id AND day BETWEEN :from AND :to;
