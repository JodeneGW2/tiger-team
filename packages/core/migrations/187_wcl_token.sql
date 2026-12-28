CREATE TABLE wcl_token (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  token      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
