SELECT id, state, result, progress, card_revision FROM agent_chat_turns WHERE chat_id = :chat_id ORDER BY id DESC LIMIT 1;
