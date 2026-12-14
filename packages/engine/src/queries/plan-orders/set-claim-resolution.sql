UPDATE plan_order_claims
SET resolution = :resolution, resolved_total_cents = :resolved_total_cents, resolved_at = :resolved_at,
  resolve_mutation_id = :resolve_mutation_id
WHERE user_id = :user_id AND id = :id AND resolution IS NULL
