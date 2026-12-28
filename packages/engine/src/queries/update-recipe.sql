UPDATE recipes SET name = :name, slot = :slot, containers = :containers,
  grocy_recipe_id = :grocy_recipe_id, source_url = :source_url, source_name = :source_name,
  source_changes = :source_changes, steps = :steps, state = 'draft', change_note = NULL, revision = revision + 1, updated_at = :now
WHERE user_id = :user_id AND id = :id AND revision = :revision RETURNING *;
