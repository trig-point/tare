SELECT turns.id, chats.id AS chat_id, chats.user_id, chats.definition, chats.history, turns.progress, chats.progress AS chat_progress, turns.card_revision
FROM agent_chat_turns turns JOIN agent_chats chats ON chats.id = turns.chat_id
WHERE turns.state IN ('running', 'settling');
