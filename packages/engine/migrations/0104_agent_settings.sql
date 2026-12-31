CREATE TABLE agent_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  driver TEXT NOT NULL CHECK (driver = 'own_key'),
  address TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_envelope TEXT
) STRICT;
