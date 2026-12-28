-- Stage B of the free-text Action route (design brief
-- 2026-10-09-clef-routes-stage-b): the visible preview. A preview is a second
-- reply with no controls, built from the shadow row's stored alternative. It
-- lives on the shadow row: no proposal row exists for it, so no claim path can
-- reach it. The preview state is queued until one terminal state; every
-- transition is conditional on the state it leaves.
ALTER TABLE shadow_runs ADD COLUMN preview_job_id TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_status TEXT CHECK (preview_status IS NULL OR preview_status IN ('queued', 'posted', 'skipped', 'abandoned', 'uncertain'));
ALTER TABLE shadow_runs ADD COLUMN preview_reason TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_claimed_at TEXT;
-- POST history, outside the mutable job ledger: written once before the first POST and never cleared or refreshed.
ALTER TABLE shadow_runs ADD COLUMN preview_post_started_at TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_payload TEXT;
-- The one conditional decision at the send boundary: set when the row, the attempt, the requester, the build and the age all passed in one statement.
ALTER TABLE shadow_runs ADD COLUMN preview_send_checked_at TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_message_id TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_posted_at TEXT;
ALTER TABLE shadow_runs ADD COLUMN preview_text TEXT;

-- A reviewer's stated judgement of one preview, apart from the reviewed meaning and the execution state.
-- Append-only: a correction is a new row, and the latest row per message is the current judgement.
CREATE TABLE shadow_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  judgement TEXT NOT NULL CHECK (judgement IN ('right', 'wrong', 'unclear')),
  note TEXT,
  evidence TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX shadow_reviews_message ON shadow_reviews(message_id, created_at);
