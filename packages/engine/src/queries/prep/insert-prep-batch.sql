INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at)
VALUES (:user_id, :week_id, :recipe_id, :recipe_revision, :recipe_name, :slot, :scale, :containers, :food_id, :prep_day, :week_revision, :mutation_id, :request_hash, :created_at)
RETURNING id
