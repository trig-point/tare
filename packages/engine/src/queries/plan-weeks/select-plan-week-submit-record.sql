SELECT id, user_id, start_day, state, revision, submitted_revision, submitted_protein_floor_g, submitted_kcal_ceiling
FROM plan_weeks WHERE user_id = :user_id AND id = :id
