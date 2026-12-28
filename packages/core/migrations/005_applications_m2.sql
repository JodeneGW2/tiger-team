PRAGMA foreign_keys = OFF;

-- M1 drafts contained an answer-bearing payload. Replace them with the
-- revisioned server-side draft shape; an old draft cannot be resumed.
DROP TABLE IF EXISTS application_oauth_states;
DROP TABLE IF EXISTS application_drafts;

CREATE TABLE application_drafts (
  token           TEXT PRIMARY KEY,
  answers         TEXT NOT NULL,
  followup        TEXT,
  followup_source TEXT CHECK (followup_source IS NULL OR followup_source IN ('generated', 'fallback')),
  history_rev     INTEGER NOT NULL DEFAULT 0,
  revision        INTEGER NOT NULL DEFAULT 0,
  posting_version  TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL
);

-- Rebuild applications to remove the obsolete character/spec columns and the
-- old discord_id name. Existing rows keep their answers and identity where
-- possible, while old statuses are mapped to the M2 lifecycle.
ALTER TABLE applications RENAME TO applications_m1;

CREATE TABLE applications (
  id                 INTEGER PRIMARY KEY,
  discord_user_id    TEXT NOT NULL,
  discord_username   TEXT NOT NULL,
  answers            TEXT NOT NULL,
  followup           TEXT NOT NULL,
  followup_source    TEXT NOT NULL CHECK (followup_source IN ('generated', 'fallback')),
  posting_version    TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'awaiting_join', 'unclaimed', 'accepted', 'declined')),
  created_at         TEXT NOT NULL,
  decided_at         TEXT,
  thread_id          TEXT,
  card_id            TEXT,
  summary            TEXT,
  joined_at          TEXT,
  next_join_check_at TEXT,
  join_deadline_at   TEXT,
  unclaimed_at       TEXT,
  decision_reason    TEXT,
  decision_message   TEXT,
  decision_by        TEXT
);

INSERT INTO applications (
  id, discord_user_id, discord_username, answers, followup,
  followup_source, posting_version, status, created_at, decided_at, thread_id
)
SELECT
  legacy.id,
  legacy.discord_id,
  COALESCE(NULLIF(legacy.discord_username, ''), legacy.discord_id),
  CASE
    WHEN json_valid(legacy.answers) = 1
    THEN CASE WHEN json_type(legacy.answers) = 'object' THEN legacy.answers ELSE '{}' END
    ELSE '{}'
  END,
  'What did you observe after the change you described that helped you decide what to try next?',
  'fallback',
  'legacy',
  CASE
    WHEN legacy.status = 'accepted' THEN 'accepted'
    WHEN legacy.status = 'declined' THEN 'declined'
    WHEN EXISTS (
      SELECT 1
      FROM applications_m1 AS newer
      WHERE newer.discord_id = legacy.discord_id
        AND newer.status NOT IN ('accepted', 'declined')
        AND (
          newer.created_at > legacy.created_at
          OR (
            newer.created_at = legacy.created_at
            AND newer.id > legacy.id
          )
        )
    ) THEN 'declined'
    ELSE 'open'
  END,
  legacy.created_at,
  legacy.decided_at,
  legacy.thread_id
FROM applications_m1 AS legacy;

DROP TABLE applications_m1;

CREATE INDEX idx_applications_status ON applications(status);
CREATE INDEX idx_applications_join_check ON applications(status, next_join_check_at);
CREATE UNIQUE INDEX idx_applications_active_user
  ON applications(discord_user_id)
  WHERE status IN ('open', 'awaiting_join', 'unclaimed');

CREATE TABLE application_human_reviews (
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  officer_id     TEXT NOT NULL REFERENCES members(id),
  scores         TEXT NOT NULL,
  reason         TEXT NOT NULL,
  reviewed_at    TEXT NOT NULL,
  PRIMARY KEY (application_id, officer_id)
);
CREATE INDEX idx_application_human_reviews_officer
  ON application_human_reviews(officer_id, application_id);

CREATE TABLE application_oauth_states (
  state_hash  TEXT PRIMARY KEY,
  token       TEXT NOT NULL REFERENCES application_drafts(token) ON DELETE CASCADE,
  revision    INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX idx_application_oauth_token ON application_oauth_states(token, consumed_at);

CREATE TABLE application_receipts (
  token          TEXT PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  consumed_at    TEXT
);
CREATE INDEX idx_application_receipts_expiry ON application_receipts(expires_at, consumed_at);

PRAGMA foreign_keys = ON;
