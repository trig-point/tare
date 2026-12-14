SELECT id, week_id, revision FROM plan_week_approvals
WHERE user_id = :user_id AND mutation_id = :mutation_id
