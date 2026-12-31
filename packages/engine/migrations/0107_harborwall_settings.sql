-- tare:rebuild
CREATE TABLE agent_settings_next (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  driver TEXT NOT NULL CHECK (driver IN ('own_key', 'harborwall')),
  address TEXT NOT NULL,
  model TEXT NOT NULL,
  api_key_envelope TEXT,
  access_id_envelope TEXT,
  access_secret_envelope TEXT
) STRICT;

INSERT INTO agent_settings_next (user_id, driver, address, model, api_key_envelope)
SELECT user_id, driver, address, model, api_key_envelope FROM agent_settings;

DROP TABLE agent_settings;
ALTER TABLE agent_settings_next RENAME TO agent_settings;

CREATE TABLE agent_harborwall_users (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  app_user_id TEXT NOT NULL UNIQUE
) STRICT;
