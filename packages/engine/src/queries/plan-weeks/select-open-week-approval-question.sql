SELECT id, prompt FROM questions
WHERE user_id = :user_id AND kind = 'approve_week' AND subject_ref = :subject_ref AND status = 'open'
ORDER BY id DESC LIMIT 1
