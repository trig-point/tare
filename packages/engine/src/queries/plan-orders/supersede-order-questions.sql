UPDATE questions SET status = 'answered', answer = NULL, answered_at = :now
WHERE user_id = :user_id AND subject_ref = :subject_ref AND status = 'open'
  AND kind IN ('confirm_order', 'order_over_limit', 'order_uncertain')
  AND id IS NOT :except_id
RETURNING id
