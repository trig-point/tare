UPDATE recipes SET source_url = :source_url, source_name = :source_name,
  source_changes = :source_changes, steps = :steps, revision = revision + 1, updated_at = :now
WHERE user_id = :user_id AND id = :id AND revision = :revision RETURNING *;
