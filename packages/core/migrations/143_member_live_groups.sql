-- Live pull analysis for member raid groups, and the live log of each watched night (docs/bot-agent-loop.md, "Live pull analysis").
--
-- A member raid group lives in the event index and the event object. It has no raids row, so roster, attendance and loot credit never see it.
-- Its pull state therefore has its own tables, with the same columns as live_pulls and live_pull_nights but keyed by the event. Nothing here
-- changes an older table, and nothing here is read by attendance, roster or loot.

-- The member raid groups that the maintenance found. The times stay in the event index. A row is made only for a published, unofficial raid.
-- When the event stops being one the maintenance sets active to 0 and keeps the row and its pull state.
CREATE TABLE member_live_groups (
  event_id  TEXT PRIMARY KEY REFERENCES event_index(id) ON DELETE CASCADE,
  title     TEXT NOT NULL,
  seen_at   TEXT NOT NULL,
  active    INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE member_live_pulls (
  report_code TEXT NOT NULL CHECK (length(report_code) BETWEEN 8 AND 32 AND report_code NOT GLOB '*[^A-Za-z0-9]*'),
  fight       INTEGER NOT NULL CHECK (fight > 0),
  event_id    TEXT NOT NULL REFERENCES member_live_groups(event_id) ON DELETE CASCADE,
  boss        TEXT NOT NULL,
  pull_number INTEGER NOT NULL CHECK (pull_number > 0),
  state       TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'posted', 'failed', 'skipped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  analysis    TEXT,
  message_ref TEXT,
  reason      TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  up          INTEGER,
  down        INTEGER,
  PRIMARY KEY (report_code, fight)
);
CREATE INDEX idx_member_live_pulls_open ON member_live_pulls(report_code, state, fight);

-- Reserve forum creation for one job at a time. A retry can recover a post after a lost response.
ALTER TABLE live_pull_nights ADD COLUMN forum_claim_until TEXT;

CREATE TABLE member_live_nights (
  forum_claim_until TEXT,
  event_id      TEXT PRIMARY KEY REFERENCES member_live_groups(event_id) ON DELETE CASCADE,
  thread_id     TEXT,
  thread_name   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  summary       TEXT,
  summary_ref   TEXT,
  summary_state TEXT CHECK (summary_state IN ('queued', 'running', 'posted', 'failed', 'skipped')),
  summary_at    TEXT,
  fights_end_at TEXT,
  fight_live    INTEGER NOT NULL DEFAULT 0
);

-- The live log of a night, for official raids and member groups alike: scope is "raid" or "member", group_id is the raid id or the event id.
-- The 5-minute maintenance writes a row when it finds a report whose log is current for a group that is in its start and end time. evidence_at is
-- the time of the last event of that report. The extra minutes read only the reports whose evidence_at is under 10 minutes old, and read nothing
-- when none is. A report belongs to one group (UNIQUE), and a group has one live report at a time.
CREATE TABLE live_watch (
  scope       TEXT NOT NULL CHECK (scope IN ('raid', 'member')),
  group_id    TEXT NOT NULL,
  report_code TEXT NOT NULL UNIQUE CHECK (length(report_code) BETWEEN 8 AND 32 AND report_code NOT GLOB '*[^A-Za-z0-9]*'),
  evidence_at TEXT NOT NULL,
  PRIMARY KEY (scope, group_id)
);
CREATE INDEX idx_live_watch_evidence ON live_watch(evidence_at);
