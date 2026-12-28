INSERT INTO recipes (user_id, name, slot, containers, state, grocy_recipe_id, source_url, source_name, source_changes, steps, created_at, updated_at)
VALUES (:user_id, :name, :slot, :containers, :state, :grocy_recipe_id, :source_url, :source_name, :source_changes, :steps, :now, :now) RETURNING *;
