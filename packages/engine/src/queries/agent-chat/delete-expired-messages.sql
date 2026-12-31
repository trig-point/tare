DELETE FROM agent_chat_messages
WHERE created_at < :cutoff AND NOT EXISTS (
  SELECT 1 FROM agent_chat_turns turns WHERE turns.chat_id = agent_chat_messages.chat_id
    AND turns.state IN ('running', 'settling')
)
RETURNING id, chat_id;
