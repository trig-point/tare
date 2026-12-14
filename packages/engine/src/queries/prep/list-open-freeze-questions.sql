SELECT id, subject_ref FROM questions
WHERE user_id = :user_id AND kind = 'freeze_container' AND status = 'open'
ORDER BY id;
