UPDATE recipes SET state = :state, dropped_from = :dropped_from, revision = revision + 1, updated_at = :now
WHERE user_id = :user_id AND id = :id AND revision = :revision RETURNING *;
