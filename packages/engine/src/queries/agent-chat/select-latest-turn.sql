SELECT id, state, result FROM agent_chat_turns WHERE chat_id = :chat_id ORDER BY id DESC LIMIT 1;
