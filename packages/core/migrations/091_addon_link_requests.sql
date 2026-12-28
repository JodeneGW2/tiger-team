-- The browser link of the Quartermaster uploader (addon/SYNC.md, "Linking a PC").
-- The uploader starts a request and opens its page. An officer presses one
-- button. The uploader's poll then gets a device token once. Only the SHA-256
-- hash of the poll secret is stored. The token is made at the poll that hands
-- it out, so no token is stored in clear and none waits in this table.
CREATE TABLE addon_link_requests (
  request_id    TEXT PRIMARY KEY,
  secret_hash   TEXT NOT NULL,
  install_name  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  member_id     TEXT REFERENCES members(id),
  confirmed_at  TEXT,
  consumed_at   TEXT
);
CREATE INDEX idx_addon_link_requests_expiry ON addon_link_requests(expires_at);
