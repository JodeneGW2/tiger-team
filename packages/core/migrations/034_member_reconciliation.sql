-- One role check per cron slot. The cursor resumes a pass after a rate limit.
CREATE TABLE member_reconciliation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_slot INTEGER NOT NULL DEFAULT -1,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  cursor TEXT NOT NULL DEFAULT ''
);
INSERT INTO member_reconciliation (id) VALUES (1);

-- A fixed member key prevents a second missing-spec reminder.
CREATE TABLE member_spec_reminders (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  attempted_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'queued', 'closed', 'failed'))
);
ALTER TABLE applications ADD COLUMN acceptance_spec TEXT;
