UPDATE agent_chat_turns SET state = 'settling' WHERE id = :id AND state = 'running';
