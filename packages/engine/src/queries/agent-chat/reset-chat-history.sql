UPDATE agent_chats SET history_from = :history_from, local_day = :local_day,
  definition = :definition, history = :history
WHERE id = :id;
