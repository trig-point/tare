INSERT INTO agent_chat_turns (id, chat_id, client_message_id, state)
VALUES (:id, :chat_id, :client_message_id, 'running') RETURNING id, state, result;
