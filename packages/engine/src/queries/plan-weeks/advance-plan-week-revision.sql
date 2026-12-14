UPDATE plan_weeks
SET revision = revision + 1, state = CASE WHEN state = 'submitted' THEN 'draft' ELSE state END
WHERE user_id = :user_id AND id = :id AND revision = :revision
RETURNING id, state
