CREATE TABLE event_index (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'cancelled')),
  created_at TEXT NOT NULL
);
CREATE INDEX event_index_start ON event_index (starts_at, id);
CREATE TABLE event_sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX event_sessions_expiry ON event_sessions (expires_at);
CREATE TABLE event_oauth_states (
  token_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
