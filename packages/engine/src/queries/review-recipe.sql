UPDATE recipes SET state = :state, change_note = :change_note, updated_at = :now
WHERE user_id = :user_id AND id = :id AND revision = :revision AND state = 'draft' RETURNING *;
