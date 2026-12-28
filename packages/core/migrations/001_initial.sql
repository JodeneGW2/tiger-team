PRAGMA foreign_keys = ON;

CREATE TABLE members (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  rank          TEXT NOT NULL DEFAULT 'member',
  duties        TEXT NOT NULL DEFAULT '[]',
  rank_set_by   TEXT REFERENCES members(id),
  rank_set_at   TEXT,
  joined_at     TEXT NOT NULL,
  left_at       TEXT,
  survey_optin  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE characters (
  id            INTEGER PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  first_name    TEXT NOT NULL,
  last_name     TEXT NOT NULL,
  class         TEXT NOT NULL,
  spec          TEXT NOT NULL,
  -- Stored role semantics: tank, healer, melee, or ranged.
  role          TEXT NOT NULL,
  is_main       INTEGER NOT NULL DEFAULT 0,
  level         INTEGER,
  UNIQUE (member_id, first_name, last_name),
  UNIQUE (id, member_id)
);
CREATE INDEX idx_characters_member ON characters(member_id);

CREATE TABLE raids (
  id            INTEGER PRIMARY KEY,
  starts_at     TEXT NOT NULL,
  ends_at       TEXT NOT NULL,
  instance      TEXT NOT NULL,
  size          INTEGER NOT NULL,
  is_optional   INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'planned',
  discord_msg   TEXT,
  discord_thread TEXT
);
CREATE INDEX idx_raids_starts ON raids(starts_at);

CREATE TABLE signups (
  raid_id       INTEGER NOT NULL REFERENCES raids(id),
  member_id     TEXT NOT NULL REFERENCES members(id),
  character_id  INTEGER,
  state         TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id),
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);

CREATE TABLE attendance (
  raid_id       INTEGER NOT NULL REFERENCES raids(id),
  member_id     TEXT NOT NULL REFERENCES members(id),
  character_id  INTEGER,
  status        TEXT NOT NULL,
  minutes       INTEGER,
  recorded_by   TEXT NOT NULL REFERENCES members(id),
  recorded_at   TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id),
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);

CREATE TABLE assignments (
  raid_id       INTEGER NOT NULL REFERENCES raids(id),
  boss          TEXT NOT NULL,
  member_id     TEXT NOT NULL REFERENCES members(id),
  role_text     TEXT,
  thread_id     TEXT,
  set_by        TEXT REFERENCES members(id),
  set_at        TEXT,
  read_at       TEXT,
  PRIMARY KEY (raid_id, boss, member_id)
);
CREATE INDEX idx_assignments_raid ON assignments(raid_id, boss);

CREATE TABLE absences (
  id            INTEGER PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  from_date     TEXT NOT NULL,
  to_date       TEXT NOT NULL,
  reason_class  TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_absences_member ON absences(member_id, from_date);

CREATE TABLE wishlists (
  character_id  INTEGER NOT NULL,
  member_id     TEXT NOT NULL,
  item_id       INTEGER,
  item_name     TEXT NOT NULL,
  item_url      TEXT,
  slot          TEXT NOT NULL,
  priority      INTEGER NOT NULL,
  upgrade_tier  TEXT NOT NULL DEFAULT 'moderate',
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (character_id, item_name),
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);

CREATE TABLE loot (
  id            INTEGER PRIMARY KEY,
  raid_id       INTEGER NOT NULL REFERENCES raids(id),
  character_id  INTEGER NOT NULL REFERENCES characters(id),
  item_id       INTEGER NOT NULL,
  item_name     TEXT NOT NULL,
  awarded_by    TEXT NOT NULL REFERENCES members(id),
  reason        TEXT,
  awarded_at    TEXT NOT NULL
);
CREATE INDEX idx_loot_raid ON loot(raid_id);
CREATE INDEX idx_loot_character ON loot(character_id);

CREATE TABLE notes (
  id            INTEGER PRIMARY KEY,
  raid_id       INTEGER REFERENCES raids(id),
  author_id     TEXT NOT NULL REFERENCES members(id),
  subject_id    TEXT REFERENCES members(id),
  body          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL
);
CREATE INDEX idx_notes_raid ON notes(raid_id);

CREATE TABLE reviews (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,
  subject_id    TEXT,
  visibility    TEXT NOT NULL DEFAULT 'officers',
  draft         TEXT,
  final         TEXT,
  public_summary TEXT,
  status        TEXT NOT NULL DEFAULT 'draft',
  created_at    TEXT NOT NULL,
  published_at  TEXT
);
CREATE INDEX idx_reviews_kind ON reviews(kind, subject_id);

CREATE TABLE applications (
  id            INTEGER PRIMARY KEY,
  discord_id    TEXT NOT NULL,
  character     TEXT NOT NULL,
  class         TEXT NOT NULL,
  spec          TEXT NOT NULL,
  answers       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',
  decided_at    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX idx_applications_status ON applications(status);

CREATE TABLE kb_docs (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  source        TEXT NOT NULL,
  audience      TEXT NOT NULL DEFAULT 'members',
  body_r2_key   TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  indexed_version INTEGER,
  indexed_at    TEXT
);

CREATE TABLE jobs (
  id            TEXT PRIMARY KEY,
  job_key       TEXT NOT NULL UNIQUE,
  kind          TEXT NOT NULL,
  payload       TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'created',
  attempts      INTEGER NOT NULL DEFAULT 0,
  result_ref    TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  finished_at   TEXT
);
CREATE INDEX idx_jobs_state ON jobs(state, updated_at);
