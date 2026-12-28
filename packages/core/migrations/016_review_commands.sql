CREATE TABLE trial_reviews (
  id                INTEGER PRIMARY KEY,
  member_id         TEXT NOT NULL REFERENCES members(id),
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'decided')),
  decision          TEXT
                    CHECK (decision IN ('raider', 'extend', 'decline')),
  extension_nights  INTEGER NOT NULL DEFAULT 0
                    CHECK (extension_nights IN (0, 2)),
  thread_id         TEXT,
  decision_action_reference TEXT,
  decided_by        TEXT REFERENCES members(id),
  decided_at        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK ((status = 'open' AND decision IS NULL AND decided_by IS NULL AND decided_at IS NULL)
      OR (status = 'decided' AND decision IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK ((decision = 'extend' AND extension_nights = 2)
      OR (decision IS NULL AND extension_nights = 0)
      OR (decision IN ('raider', 'decline') AND extension_nights = 0))
);
CREATE UNIQUE INDEX idx_trial_reviews_open_member
  ON trial_reviews(member_id) WHERE status = 'open';
CREATE INDEX idx_trial_reviews_member ON trial_reviews(member_id, created_at);

CREATE TABLE trial_review_scores (
  trial_review_id  INTEGER NOT NULL REFERENCES trial_reviews(id) ON DELETE CASCADE,
  officer_id       TEXT NOT NULL REFERENCES members(id),
  preparation      INTEGER NOT NULL CHECK (preparation BETWEEN 1 AND 4),
  execution        INTEGER NOT NULL CHECK (execution BETWEEN 1 AND 4),
  communication    INTEGER NOT NULL CHECK (communication BETWEEN 1 AND 4),
  reliability      INTEGER NOT NULL CHECK (reliability BETWEEN 1 AND 4),
  rationale        TEXT NOT NULL,
  reviewed_at      TEXT NOT NULL,
  PRIMARY KEY (trial_review_id, officer_id)
);
CREATE TABLE review_role_deliveries (
  trial_review_id INTEGER NOT NULL REFERENCES trial_reviews(id) ON DELETE CASCADE,
  member_id       TEXT NOT NULL REFERENCES members(id),
  decision        TEXT NOT NULL CHECK (decision IN ('raider', 'decline')),
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (trial_review_id, member_id)
);
CREATE INDEX idx_review_role_deliveries_state ON review_role_deliveries(state, updated_at);
CREATE INDEX idx_trial_review_scores_officer
  ON trial_review_scores(officer_id, reviewed_at);

-- References contain only opaque action ids. Typed review text stays in the
-- modal and is never copied into Discord component identifiers or this table.
CREATE TABLE review_command_actions (
  reference    TEXT PRIMARY KEY,
  actor_id     TEXT NOT NULL REFERENCES members(id),
  kind         TEXT NOT NULL CHECK (kind IN ('trial-score', 'trial-decision', 'raid-draft')),
  target_id    TEXT NOT NULL,
  decision     TEXT CHECK (decision IN ('raider', 'extend', 'decline')),
  review_id    INTEGER REFERENCES trial_reviews(id) ON DELETE CASCADE,
  workflow_id  TEXT,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  consumed_at  TEXT,
  CHECK ((kind IN ('trial-score', 'trial-decision') AND review_id IS NOT NULL AND workflow_id IS NULL)
      OR (kind = 'raid-draft' AND review_id IS NULL AND workflow_id IS NOT NULL))
);
CREATE INDEX idx_review_command_actions_actor
  ON review_command_actions(actor_id, expires_at, consumed_at);
CREATE INDEX idx_review_command_actions_review
  ON review_command_actions(review_id, kind, consumed_at);
