SELECT id, answer_schema FROM questions
WHERE user_id = :user_id AND kind = 'sign_off_day'
  AND subject_ref = :day AND status = 'open'
LIMIT 1;
