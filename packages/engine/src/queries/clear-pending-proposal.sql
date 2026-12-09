UPDATE activity_sessions SET coach_proposal = NULL
WHERE user_id = :user_id AND id = :id AND CAST(json_extract(coach_proposal, '$.status') AS TEXT) = 'pending';
