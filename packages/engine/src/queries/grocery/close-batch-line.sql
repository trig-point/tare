UPDATE grocery_batch_lines SET state = :state, revision = revision + 1,
  restore_hold = CASE WHEN CAST(:settle AS INTEGER) = 1 THEN 0 ELSE restore_hold END
WHERE batch_id = :batch_id AND number = :number AND state != 'finished'
  AND (CAST(:settle AS INTEGER) = 0 OR :state != 'finished' OR plan IS NOT NULL);
