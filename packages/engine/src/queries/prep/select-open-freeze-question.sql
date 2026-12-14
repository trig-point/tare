SELECT id FROM questions
WHERE user_id = :user_id AND kind = 'freeze_container' AND subject_ref = :subject_ref AND status = 'open'
ORDER BY id LIMIT 1;
