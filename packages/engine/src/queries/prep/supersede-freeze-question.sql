UPDATE questions SET status = 'answered', answer = NULL, answered_at = :now
WHERE user_id = :user_id AND id = :id AND kind = 'freeze_container' AND status = 'open'
RETURNING id;
