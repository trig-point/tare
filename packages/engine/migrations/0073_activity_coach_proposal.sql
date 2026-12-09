-- The coach's proposed load changes for a logged workout: JSON with a status and its lines.
ALTER TABLE activity_sessions ADD COLUMN coach_proposal TEXT
  CHECK (coach_proposal IS NULL OR json_valid(coach_proposal));
