UPDATE plan_weeks
SET state = 'submitted', change_note = NULL, submitted_revision = revision,
  submitted_protein_floor_g = :protein_floor_g, submitted_kcal_ceiling = :kcal_ceiling, submitted_at = :now
WHERE user_id = :user_id AND id = :id AND revision = :revision AND state IN ('draft', 'changes_requested')
RETURNING id
