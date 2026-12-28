-- Timed reminders that a member asks the bot for in chat.
-- due_at is a UTC instant (ISO 8601). time_zone is the zone the member's wall-clock time was read in, kept for the answer.
-- status: open (waiting or being delivered), sent, cancelled, failed (no way to reach the member).
-- (request_id, call_id) makes a repeat of the same tool call return the same reminder.
-- channel_ref and dm_ref are the postOnce receipts: a retry reads them before it posts, so a reminder goes out once.
-- claimed_at is a short lease, so two overlapping cron runs do not deliver the same reminder.
CREATE TABLE member_reminders (
  id            TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  call_id       TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  body          TEXT NOT NULL,
  due_at        TEXT NOT NULL,
  time_zone     TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'sent', 'cancelled', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  claimed_at    TEXT,
  delivered_via TEXT CHECK (delivered_via IN ('channel', 'dm')),
  channel_ref   TEXT,
  dm_ref        TEXT,
  created_at    TEXT NOT NULL,
  finished_at   TEXT,
  UNIQUE (request_id, call_id)
);

CREATE INDEX member_reminders_due ON member_reminders (status, due_at);

CREATE INDEX member_reminders_member ON member_reminders (member_id, status, due_at);
