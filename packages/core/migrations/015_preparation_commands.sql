ALTER TABLE notes ADD COLUMN boss TEXT;
ALTER TABLE notes ADD COLUMN interaction_id TEXT;

CREATE UNIQUE INDEX idx_notes_interaction
  ON notes(author_id, interaction_id)
  WHERE interaction_id IS NOT NULL;

-- A brief and its boss threads are recorded only after Discord creates them.
-- Commands never manufacture a channel or message reference.
CREATE TABLE prep_briefs (
  raid_id      INTEGER PRIMARY KEY REFERENCES raids(id),
  channel_id   TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  brief_url    TEXT NOT NULL,
  doc_links    TEXT NOT NULL DEFAULT '[]',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE prep_boss_threads (
  raid_id      INTEGER NOT NULL REFERENCES raids(id),
  boss         TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (raid_id, boss)
);
CREATE INDEX idx_prep_boss_threads_thread
  ON prep_boss_threads(thread_id);

-- Private, short-lived state for deferred /ask work. The adapter keeps the
-- response reference opaque and expires it after fifteen minutes.
CREATE TABLE preparation_actions (
  id              TEXT PRIMARY KEY,
  interaction_id  TEXT NOT NULL UNIQUE,
  actor_id        TEXT NOT NULL REFERENCES members(id),
  question        TEXT NOT NULL,
  reply_ref       TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending', 'running', 'done', 'failed')),
  claimed_at      TEXT,
  answer          TEXT,
  source_titles   TEXT NOT NULL DEFAULT '[]',
  error           TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL
);
CREATE TABLE preparation_assignment_actions (
  interaction_id TEXT PRIMARY KEY,
  actor_id       TEXT NOT NULL REFERENCES members(id),
  raid_id        INTEGER NOT NULL REFERENCES raids(id),
  boss           TEXT NOT NULL,
  member_id      TEXT NOT NULL REFERENCES members(id),
  role_text      TEXT NOT NULL,
  thread_id      TEXT,
  job_id         TEXT NOT NULL UNIQUE,
  applied_at     TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX idx_preparation_assignment_actions_target
  ON preparation_assignment_actions(raid_id, boss, member_id, created_at);
CREATE INDEX idx_preparation_actions_expiry
  ON preparation_actions(actor_id, expires_at, state);
