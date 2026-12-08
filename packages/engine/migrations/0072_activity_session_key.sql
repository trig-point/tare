-- The scheduled session a logged workout did, so a reload still resolves today to it.
ALTER TABLE activity_sessions ADD COLUMN session_key TEXT;
