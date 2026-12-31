INSERT INTO agent_chat_turns (id, chat_id, client_message_id, state, card_revision)
VALUES (:id, :chat_id, :client_message_id, 'running', :card_revision)
RETURNING id, state, result;
