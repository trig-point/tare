-- One row per container operation, so a retried mutation id returns the stored result.
CREATE TABLE prep_container_actions (
  user_id INTEGER NOT NULL,
  mutation_id TEXT NOT NULL CHECK (length(mutation_id) = 36 AND mutation_id = lower(mutation_id)),
  action TEXT NOT NULL CHECK (action IN ('move', 'freeze', 'discard')),
  container_id INTEGER NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  result TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') IS created_at),
  PRIMARY KEY (user_id, mutation_id),
  FOREIGN KEY (user_id, container_id) REFERENCES prep_containers(user_id, id)
) STRICT;
