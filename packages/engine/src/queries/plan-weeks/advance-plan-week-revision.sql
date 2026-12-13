UPDATE plan_weeks SET revision = revision + 1
WHERE user_id = :user_id AND id = :id AND revision = :revision
RETURNING id
