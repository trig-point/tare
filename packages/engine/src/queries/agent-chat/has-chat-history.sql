SELECT id FROM agent_chat_messages
WHERE chat_id = :chat_id AND id > :history_from AND role != 'divider'
LIMIT 1;
