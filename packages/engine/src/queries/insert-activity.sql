INSERT INTO activity_sessions (user_id, client_id, timing, started_at, day, duration_minutes, kind, calories, notes, source, source_record_id, session_key, rotation_entry, created_at)
VALUES (:user_id, :client_id, :timing, :started_at, :day, :duration_minutes, :kind, :calories, :notes, :source, NULL, :session_key, :rotation_entry, :created_at)
ON CONFLICT (user_id, client_id) DO NOTHING
RETURNING id, user_id, client_id, timing, started_at, day, duration_minutes, kind, calories, notes, source, source_record_id, session_key, rotation_entry, created_at;
