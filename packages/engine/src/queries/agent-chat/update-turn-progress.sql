UPDATE agent_chat_turns SET progress = :progress WHERE id = :id AND state IN ('running', 'settling');
