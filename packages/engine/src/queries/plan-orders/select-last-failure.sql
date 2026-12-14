SELECT failure_reason FROM plan_order_claims
WHERE user_id = :user_id AND intent_id = :intent_id AND result_kind = 'failed'
ORDER BY id DESC LIMIT 1
