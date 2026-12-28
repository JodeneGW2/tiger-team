-- The raider installer (addon/SYNC.md, "Installer flow"). The installer starts a
-- request and opens its page. A guild member presses Install on this PC. The
-- installer's next poll then gets a download grant once. The grant works for 10
-- minutes, only for the raider downloads; it is not a sync token. Only the
-- SHA-256 hashes of the poll secret and of the grant are stored.
CREATE TABLE addon_install_requests (
  request_id        TEXT PRIMARY KEY,
  secret_hash       TEXT NOT NULL,
  install_name      TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  member_id         TEXT REFERENCES members(id),
  confirmed_at      TEXT,
  consumed_at       TEXT,
  grant_hash        TEXT UNIQUE,
  grant_expires_at  TEXT
);
CREATE INDEX idx_addon_install_requests_expiry ON addon_install_requests(expires_at);
