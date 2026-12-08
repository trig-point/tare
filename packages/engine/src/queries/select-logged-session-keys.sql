SELECT session_key FROM activity_sessions WHERE user_id = :user_id AND day = :day AND session_key IS NOT NULL ORDER BY id;
