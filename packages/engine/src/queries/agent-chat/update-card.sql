UPDATE agent_chats SET card = :card, card_revision = :card_revision
WHERE id = :id AND card_revision = :previous_revision;
