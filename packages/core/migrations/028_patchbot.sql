-- Feed state and delivery records survive Worker restarts and source outages.
CREATE TABLE patchbot_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  initialized_at TEXT,
  last_poll_slot INTEGER NOT NULL DEFAULT -1,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
INSERT INTO patchbot_state (id) VALUES (1);

CREATE TABLE patchbot_items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('skipped', 'pending', 'posted')),
  result_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_patchbot_pending ON patchbot_items(state, published_at, id);
