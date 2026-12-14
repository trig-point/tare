UPDATE questions SET status = 'answered', answer = NULL, answered_at = :now
WHERE user_id = :user_id AND subject_ref = :subject_ref AND status = 'open'
  AND kind = 'approve_week'
RETURNING id
