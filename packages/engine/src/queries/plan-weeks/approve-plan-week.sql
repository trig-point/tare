UPDATE plan_weeks SET state = 'approved'
WHERE user_id = :user_id AND id = :id AND state = 'submitted' AND revision = :revision
RETURNING id
