INSERT INTO medication_schedule_revisions
  (medication_id, effective_from, effective_to, timezone, days, times, interval_days)
VALUES (:medication_id, :effective_from, :effective_to, :timezone, :days, :times, :interval_days)
RETURNING *
