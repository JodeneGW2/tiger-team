-- Backfill pre-065 discord_admin_effects rows that have NULL state and enforce NOT NULL.
-- done = 1 means applied; done = 0 means sending.
-- Keep fence, operation_id, and updated_at NULL when they were absent.
CREATE TABLE discord_admin_effects_new (
  message_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  step INTEGER NOT NULL,
  action INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('prepared', 'sending', 'applied', 'failed', 'uncertain')),
  fence TEXT,
  operation_id TEXT,
  updated_at TEXT,
  PRIMARY KEY (message_id, step, action)
);

INSERT INTO discord_admin_effects_new (message_id, step, action, snapshot, done, state, fence, operation_id, updated_at)
SELECT
  message_id,
  step,
  action,
  snapshot,
  done,
  COALESCE(state, CASE WHEN done = 1 THEN 'applied' ELSE 'sending' END),
  fence,
  operation_id,
  updated_at
FROM discord_admin_effects;

DROP TABLE discord_admin_effects;

ALTER TABLE discord_admin_effects_new RENAME TO discord_admin_effects;
