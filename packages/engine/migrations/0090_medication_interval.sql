-- Set means due N days after the last dose: no weekdays and one time.
ALTER TABLE medication_schedule_revisions ADD COLUMN interval_days INTEGER CHECK (
  interval_days IS NULL
  OR (interval_days BETWEEN 1 AND 365 AND days = '[]' AND json_array_length(times) = 1)
);
