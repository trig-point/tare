UPDATE grocery_batch_lines
SET state = 'ready', plan = :plan, confirmed_plan = :plan,
    predecessors = :predecessors, revision = revision + 1
WHERE batch_id = :batch_id AND number = :number AND state = 'draft' AND restore_hold = 0;
