UPDATE medication_doses
SET revision_id = :revision_id, slot_date = :slot_date, slot_time = :slot_time, slot_at = :slot_at, scheduled_at = :scheduled_at
WHERE id = :id AND status = 'scheduled'
