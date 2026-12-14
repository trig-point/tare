UPDATE plan_order_claims
SET result_kind = :result_kind, result_total_cents = :result_total_cents,
  result_out_of_pocket_cents = :result_out_of_pocket_cents, overage_cents = :overage_cents,
  external_order_id = :external_order_id, failure_reason = :failure_reason, result_at = :result_at
WHERE user_id = :user_id AND id = :id AND result_kind IS NULL
