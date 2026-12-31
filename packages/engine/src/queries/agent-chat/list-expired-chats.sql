SELECT chats.id FROM agent_chats chats
WHERE chats.updated_at <= :cutoff AND NOT EXISTS (
  SELECT 1 FROM agent_chat_turns turns WHERE turns.chat_id = chats.id
    AND turns.state IN ('running', 'settling')
);
