UPDATE questions SET status = 'answered', answer = NULL, answered_at = :now
WHERE user_id = :user_id AND subject_ref = :subject_ref AND kind = 'payer_card_missing' AND status = 'open'
