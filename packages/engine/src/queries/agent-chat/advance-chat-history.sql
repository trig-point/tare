UPDATE agent_chats
SET history_from = MAX(history_from, MIN(:through_id, COALESCE((
  SELECT MIN(messages.id) - 1 FROM agent_chat_messages messages
  WHERE messages.chat_id = agent_chats.id AND messages.id > agent_chats.history_from
), :through_id)))
WHERE id = :id;
