CREATE TABLE grocery_ignored_keys (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mapping_key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  restore_nonce TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, mapping_key)
) STRICT;
