-- Newest first, capped: a group not trained in 200 scheduled workouts starts over.
SELECT day, session_key, rotation_entry, created_at FROM activity_sessions
WHERE user_id = :user_id AND day <= :day AND session_key IS NOT NULL
ORDER BY day DESC, id DESC LIMIT 200;
