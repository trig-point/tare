UPDATE agent_chat_turns SET state = 'finished', progress = NULL, result = :result
WHERE id = :id AND state IN ('running', 'settling');
