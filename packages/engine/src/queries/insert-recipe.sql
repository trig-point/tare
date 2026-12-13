INSERT INTO recipes (user_id, name, slot, containers, state, grocy_recipe_id, created_at, updated_at)
VALUES (:user_id, :name, :slot, :containers, :state, :grocy_recipe_id, :now, :now) RETURNING *;
