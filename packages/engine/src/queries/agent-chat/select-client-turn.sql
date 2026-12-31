SELECT turns.id, turns.state, turns.result, messages.content
FROM agent_chat_turns turns JOIN agent_chat_messages messages ON messages.id = turns.id
WHERE turns.chat_id = :chat_id AND turns.client_message_id = :client_message_id LIMIT 1;
