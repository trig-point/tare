SELECT id, user_id, client_id, timing, started_at, day, duration_minutes, kind, calories, notes, source, source_record_id, session_key, rotation_entry, created_at
FROM activity_sessions WHERE user_id = :user_id AND client_id = :client_id LIMIT 1;
