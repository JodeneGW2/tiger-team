-- Stage C message delivery (design brief 2026-10-09-clef-routes-stage-c). Every
-- message the pilot posts (a proposal, a question, a fail-closed reply) has one
-- delivery row: the exact base payload and the post start are written before
-- the first POST and never cleared; the message id is the proof of delivery.
-- Later edits are rendered from the durable request rows; the delivered hash
-- and the dirty flag tell the sweep when the message on Discord is stale.
-- No trigger: D1 counts trigger writes in meta.changes, and the proposal and
-- admin transitions check that count. The desired message is derived from the
-- current rows instead of a stored revision.
CREATE TABLE pilot_deliveries (
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('proposal', 'question', 'reply')),
  channel_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  post_started_at TEXT,
  message_id TEXT,
  posted_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'posted', 'uncertain', 'abandoned')),
  status_reason TEXT,
  delivered_hash TEXT,
  dirty INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1)),
  PRIMARY KEY (request_id, kind)
);

-- One row per PATCH attempt, written before the send and never cleared by
-- another attempt's success. An attempt is settled only by its own conclusive
-- response; a thrown call stays ambiguous and keeps its repair obligation.
CREATE TABLE pilot_edit_attempts (
  token TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  hash TEXT NOT NULL,
  started_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sent', 'finished', 'late', 'failed', 'unresolved')),
  finished_at TEXT
);
CREATE INDEX pilot_edit_attempts_open ON pilot_edit_attempts(state, started_at);
