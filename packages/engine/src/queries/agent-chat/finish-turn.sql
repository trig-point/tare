UPDATE agent_chat_turns SET state = 'finished', result = :result
WHERE id = :id AND state IN ('running', 'settling');
