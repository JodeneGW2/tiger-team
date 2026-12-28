-- One #bot-log line per event. The key makes a repeated event a no-op.
-- A cron tick puts all open lines in one batch, and the batch is one post job.
CREATE TABLE bot_log_events (
  key TEXT PRIMARY KEY,
  line TEXT NOT NULL,
  created_at TEXT NOT NULL,
  batch TEXT
);
CREATE INDEX bot_log_events_open ON bot_log_events(batch, created_at);

-- Server members the member check has seen, so a new user is logged once per join.
CREATE TABLE guild_members_seen (
  id TEXT PRIMARY KEY,
  seen_at TEXT NOT NULL
);

-- The last nickname mismatch logged for a member, so it is logged once per change.
CREATE TABLE member_nickname_checks (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  nickname TEXT NOT NULL,
  character TEXT NOT NULL
);

-- GLM calls that used the fallback model, per UTC hour and reason.
CREATE TABLE ai_fallback_hours (
  hour TEXT NOT NULL,
  reason TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (hour, reason)
);
