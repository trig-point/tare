UPDATE questions SET answer_schema = :answer_schema
WHERE user_id = :user_id AND id = :id AND status = 'open'
RETURNING id;
