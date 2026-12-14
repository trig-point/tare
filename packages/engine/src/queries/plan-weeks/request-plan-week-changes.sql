UPDATE plan_weeks SET state = 'changes_requested', change_note = :note
WHERE user_id = :user_id AND id = :id AND state = 'submitted' AND revision = :revision
RETURNING id
