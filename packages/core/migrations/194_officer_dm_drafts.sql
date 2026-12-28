-- Officer DM drafts: text that an officer asked the bot to send to named members, held until an officer presses Post

CREATE TABLE officer_dm_drafts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id         TEXT NOT NULL,
  call_id            TEXT NOT NULL,
  requester_id       TEXT NOT NULL,
  recipients         TEXT NOT NULL,
  parts              TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent', 'discarded')),
  preview_channel_id TEXT NOT NULL,
  preview_message_id TEXT,
  decided_by         TEXT,
  decided_at         TEXT,
  results            TEXT,
  created_at         TEXT NOT NULL,
  UNIQUE (request_id, call_id)
);
