-- Bounty Board: recruit raid prep needs that the bot matches into runs for volunteers (docs/bot-agent-loop.md).
--
-- It is separate from the anonymous monthly survey (survey_responses). A recruit lists a character and up to two goals in their own words.
-- When two recruits need the same thing, one run is posted for a real tank and healer to claim. Nothing here sends anything by itself:
-- an invite goes out only for an officer's confirmed command or for a campaign row that an operator inserts on purpose.

-- One row for each member that got the invite. The delivery job id is also keyed by member, so a repeat never sends a second DM.
CREATE TABLE bounty_invites (
  member_id  TEXT PRIMARY KEY REFERENCES members(id),
  invited_by TEXT NOT NULL,
  invited_at TEXT NOT NULL
);

-- A one-shot send that an operator opens with explicit recipient ids. The tick checks each recipient again and queues the invite DMs once.
-- The migration inserts no row.
CREATE TABLE bounty_campaigns (
  id         TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  recipients TEXT NOT NULL CHECK (json_valid(recipients) AND json_type(recipients) = 'array'),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done')),
  sent       INTEGER,
  done_at    TEXT
);

-- The character a recruit shows on a run post.
CREATE TABLE bounty_profiles (
  member_id  TEXT PRIMARY KEY REFERENCES members(id),
  character  TEXT NOT NULL CHECK (length(character) BETWEEN 1 AND 40),
  updated_at TEXT NOT NULL
);

-- Up to two goals for each recruit. need_key is the folded text: two recruits that write the same words (any case or punctuation) match.
CREATE TABLE bounty_needs (
  member_id  TEXT NOT NULL REFERENCES members(id),
  slot       INTEGER NOT NULL CHECK (slot IN (1, 2)),
  need_key   TEXT NOT NULL CHECK (length(need_key) BETWEEN 1 AND 60),
  label      TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (member_id, slot),
  UNIQUE (member_id, need_key)
);
CREATE INDEX idx_bounty_needs_key ON bounty_needs(need_key, updated_at);

-- One run post for each matched group. message_id is set when the post job has posted it. revision counts changes; posted_revision is the
-- one that the post shows, so a change that the live edit missed is edited by the next tick.
-- closed_at is the time of the end: the people who left with the run have ended_at = closed_at, so the final post can still name them.
CREATE TABLE bounty_runs (
  id              TEXT PRIMARY KEY CHECK (length(id) = 12),
  need_key        TEXT NOT NULL,
  label           TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'cancelled')),
  channel_id      TEXT NOT NULL,
  message_id      TEXT,
  revision        INTEGER NOT NULL DEFAULT 1,
  posted_revision INTEGER NOT NULL DEFAULT 1,
  closed_at       TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX idx_bounty_runs_open ON bounty_runs(state, created_at);

-- The people of a run: 2 or 3 recruits, one tank and one healer. A row ends with ended_at, so a released claim can be claimed again.
CREATE TABLE bounty_run_members (
  id        INTEGER PRIMARY KEY,
  run_id    TEXT NOT NULL REFERENCES bounty_runs(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  role      TEXT NOT NULL CHECK (role IN ('recruit', 'tank', 'healer')),
  need_key  TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  ended_at  TEXT
);
-- A person is once in a run. A role is held once. A recruit is in one run for each goal.
CREATE UNIQUE INDEX uq_bounty_run_person ON bounty_run_members(run_id, member_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX uq_bounty_run_role ON bounty_run_members(run_id, role) WHERE ended_at IS NULL AND role IN ('tank', 'healer');
CREATE UNIQUE INDEX uq_bounty_recruit_need ON bounty_run_members(member_id, need_key) WHERE ended_at IS NULL AND role = 'recruit';

-- A second save can race the first after both read the same open spot.
CREATE TRIGGER bounty_check_join BEFORE INSERT ON bounty_run_members
BEGIN
  SELECT RAISE(ABORT, 'Run is closed')
    WHERE NOT EXISTS (SELECT 1 FROM bounty_runs WHERE id = NEW.run_id AND state = 'open' AND need_key = NEW.need_key);
  SELECT RAISE(ABORT, 'Recruit spot is unavailable')
    WHERE NEW.role = 'recruit' AND (
      (SELECT COUNT(*) FROM bounty_run_members WHERE run_id = NEW.run_id AND role = 'recruit' AND ended_at IS NULL) >= 3
      OR NOT EXISTS (SELECT 1 FROM bounty_needs WHERE member_id = NEW.member_id AND need_key = NEW.need_key)
    );
END;
