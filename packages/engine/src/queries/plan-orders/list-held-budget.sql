SELECT intent.id AS intent_id, intent.state,
  CASE WHEN intent.state = 'placed'
    THEN (SELECT coalesce(claim.resolved_total_cents, claim.result_total_cents) FROM plan_order_claims claim
      WHERE claim.user_id = intent.user_id AND claim.intent_id = intent.id
        AND (claim.result_kind = 'placed' OR claim.resolution = 'placed'))
    ELSE coalesce(
      (SELECT claim.result_total_cents FROM plan_order_claims claim
        WHERE claim.user_id = intent.user_id AND claim.intent_id = intent.id AND claim.result_kind = 'placed'),
      (SELECT cart.total_cents FROM plan_order_carts cart
        WHERE cart.user_id = intent.user_id AND cart.intent_id = intent.id AND cart.cleared_at IS NULL))
  END AS amount_cents
FROM plan_order_intents intent
WHERE intent.user_id = :user_id AND intent.payer_id = :payer_id AND intent.day = :day
  AND intent.state IN ('placing', 'uncertain', 'placed')
