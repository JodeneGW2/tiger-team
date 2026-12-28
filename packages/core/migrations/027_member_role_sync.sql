-- Class and raid-role delivery state. Member and character columns stay the same.
CREATE TABLE member_role_sync (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  desired_class TEXT,
  desired_role TEXT,
  config_key TEXT NOT NULL,
  managed_role_ids TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  completed_revision INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  lease_token TEXT,
  lease_until TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_member_role_sync_pending ON member_role_sync(next_attempt_at, lease_until);
