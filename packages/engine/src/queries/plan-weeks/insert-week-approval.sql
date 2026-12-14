INSERT INTO plan_week_approvals (user_id, week_id, revision, protein_floor_g, kcal_ceiling, mutation_id, approved_at)
VALUES (:user_id, :week_id, :revision, :protein_floor_g, :kcal_ceiling, :mutation_id, :approved_at)
RETURNING id
