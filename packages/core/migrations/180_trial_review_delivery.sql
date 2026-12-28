-- Record owed decision notices and member outcomes on trial_reviews and track
-- retry backoff, stops and alerts on review_role_deliveries. Defaults keep
-- rows decided by the 4711e306 Worker during rollout pending, and rows decided
-- before this migration are marked done.
ALTER TABLE trial_reviews ADD COLUMN decision_notice_state TEXT DEFAULT 'pending'
  CHECK (decision_notice_state IS NULL OR decision_notice_state IN ('pending', 'done', 'failed'));

ALTER TABLE trial_reviews ADD COLUMN decision_notice_ref TEXT
  CHECK (decision_notice_ref IS NULL OR length(trim(decision_notice_ref)) > 0);

ALTER TABLE trial_reviews ADD COLUMN decision_notice_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(decision_notice_attempts) = 'integer' AND decision_notice_attempts >= 0);

ALTER TABLE trial_reviews ADD COLUMN decision_notice_next_attempt_at TEXT
  CHECK (decision_notice_next_attempt_at IS NULL OR length(trim(decision_notice_next_attempt_at)) > 0);

ALTER TABLE trial_reviews ADD COLUMN decision_notice_alerted_at TEXT
  CHECK (decision_notice_alerted_at IS NULL OR length(trim(decision_notice_alerted_at)) > 0);

ALTER TABLE trial_reviews ADD COLUMN decision_outcome_state TEXT NOT NULL DEFAULT 'pending'
  CHECK (decision_outcome_state IN ('pending', 'done'));

UPDATE trial_reviews
SET decision_notice_state = CASE
      WHEN thread_id IS NOT NULL AND length(trim(thread_id)) > 0 THEN 'done'
      ELSE NULL
    END,
    decision_outcome_state = 'done'
WHERE status = 'decided';

CREATE INDEX idx_trial_reviews_pending_delivery
  ON trial_reviews(updated_at, id)
  WHERE status = 'decided' AND (decision_notice_state = 'pending' OR decision_outcome_state = 'pending');

-- SQLite cannot widen a CHECK constraint in place, so rebuild to add stopped.
CREATE TABLE review_role_deliveries_new (
  trial_review_id INTEGER NOT NULL REFERENCES trial_reviews(id) ON DELETE CASCADE,
  member_id       TEXT NOT NULL REFERENCES members(id),
  decision        TEXT NOT NULL CHECK (decision IN ('raider', 'decline')),
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed', 'stopped')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  next_attempt_at TEXT CHECK (next_attempt_at IS NULL OR length(trim(next_attempt_at)) > 0),
  stopped_at      TEXT CHECK (stopped_at IS NULL OR length(trim(stopped_at)) > 0),
  stop_reason     TEXT CHECK (stop_reason IS NULL OR length(trim(stop_reason)) > 0),
  alerted_at      TEXT CHECK (alerted_at IS NULL OR length(trim(alerted_at)) > 0),
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (trial_review_id, member_id),
  CHECK (state = 'stopped' OR (stopped_at IS NULL AND stop_reason IS NULL))
);

INSERT INTO review_role_deliveries_new (
  trial_review_id, member_id, decision, state, attempts, last_error, updated_at
)
SELECT trial_review_id, member_id, decision, state, attempts, last_error, updated_at
FROM review_role_deliveries;

DROP TABLE review_role_deliveries;

ALTER TABLE review_role_deliveries_new RENAME TO review_role_deliveries;

CREATE INDEX idx_review_role_deliveries_state ON review_role_deliveries(state, updated_at);

CREATE INDEX idx_review_role_deliveries_due
  ON review_role_deliveries(state, next_attempt_at, updated_at, trial_review_id)
  WHERE state IN ('pending', 'failed');
