-- One baseline for each added Forever news source. Wowhead keeps its baseline in patchbot_state.
-- A source has no baseline until its first good poll; that poll saves its current items as skipped, so a new source never floods the channel.
-- last_success_at starts at the migration time, so a source that never works raises its alert after one day.
CREATE TABLE patchbot_sources (
  source TEXT PRIMARY KEY,
  initialized_at TEXT,
  last_success_at TEXT NOT NULL
);
INSERT INTO patchbot_sources (source, last_success_at) VALUES
  ('icy-veins', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('foreverchanges', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
