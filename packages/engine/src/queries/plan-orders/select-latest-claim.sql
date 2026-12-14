SELECT id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at, result_kind, result_total_cents, result_out_of_pocket_cents, overage_cents, external_order_id, failure_reason, result_at, resolution, resolved_total_cents, resolved_at, resolve_mutation_id
FROM plan_order_claims WHERE user_id = :user_id AND intent_id = :intent_id ORDER BY id DESC LIMIT 1
