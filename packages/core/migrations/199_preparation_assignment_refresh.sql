-- Durable boss assignment message refresh queue for signup and membership changes.
CREATE TABLE preparation_assignment_refreshes (
  raid_id         INTEGER NOT NULL REFERENCES raids(id),
  boss            TEXT NOT NULL,
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT,
  lease_token     TEXT,
  lease_until     TEXT,
  last_error      TEXT,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (raid_id, boss)
);

CREATE INDEX idx_preparation_assignment_refreshes_due
  ON preparation_assignment_refreshes(next_attempt_at, lease_until, updated_at, raid_id, boss);

CREATE TRIGGER prep_assignment_refresh_signup_insert
AFTER INSERT ON signups
WHEN NEW.state IN ('in', 'late', 'reserve')
BEGIN
  INSERT INTO preparation_assignment_refreshes (raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at)
  SELECT pt.raid_id, pt.boss, 1, 0, NULL, NULL, COALESCE(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  FROM prep_boss_threads AS pt
  JOIN prep_briefs AS pb ON pb.raid_id = pt.raid_id
  JOIN raids AS r ON r.id = pt.raid_id AND r.status <> 'cancelled'
  JOIN assignments AS a ON a.raid_id = pt.raid_id AND a.boss = pt.boss AND a.member_id = NEW.member_id AND a.role_text IS NOT NULL
  WHERE pt.raid_id = NEW.raid_id
  ON CONFLICT(raid_id, boss) DO UPDATE SET
    revision = preparation_assignment_refreshes.revision + 1,
    attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER prep_assignment_refresh_signup_update
AFTER UPDATE OF state, character_id ON signups
WHEN (
  (OLD.state IN ('in', 'late', 'reserve')) <> (NEW.state IN ('in', 'late', 'reserve'))
  OR (NEW.state IN ('in', 'late', 'reserve') AND OLD.character_id IS NOT NEW.character_id)
)
BEGIN
  INSERT INTO preparation_assignment_refreshes (raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at)
  SELECT pt.raid_id, pt.boss, 1, 0, NULL, NULL, COALESCE(NEW.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  FROM prep_boss_threads AS pt
  JOIN prep_briefs AS pb ON pb.raid_id = pt.raid_id
  JOIN raids AS r ON r.id = pt.raid_id AND r.status <> 'cancelled'
  JOIN assignments AS a ON a.raid_id = pt.raid_id AND a.boss = pt.boss AND a.member_id = NEW.member_id AND a.role_text IS NOT NULL
  WHERE pt.raid_id = NEW.raid_id
  ON CONFLICT(raid_id, boss) DO UPDATE SET
    revision = preparation_assignment_refreshes.revision + 1,
    attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER prep_assignment_refresh_signup_delete
AFTER DELETE ON signups
WHEN OLD.state IN ('in', 'late', 'reserve')
BEGIN
  INSERT INTO preparation_assignment_refreshes (raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at)
  SELECT pt.raid_id, pt.boss, 1, 0, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM prep_boss_threads AS pt
  JOIN prep_briefs AS pb ON pb.raid_id = pt.raid_id
  JOIN raids AS r ON r.id = pt.raid_id AND r.status <> 'cancelled'
  JOIN assignments AS a ON a.raid_id = pt.raid_id AND a.boss = pt.boss AND a.member_id = OLD.member_id AND a.role_text IS NOT NULL
  WHERE pt.raid_id = OLD.raid_id
  ON CONFLICT(raid_id, boss) DO UPDATE SET
    revision = preparation_assignment_refreshes.revision + 1,
    attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER prep_assignment_refresh_member_eligibility
AFTER UPDATE OF left_at, rank ON members
WHEN (
  (OLD.left_at IS NULL AND OLD.rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve'))
  <> (NEW.left_at IS NULL AND NEW.rank IN ('gm', 'officer', 'raider', 'founding', 'trial', 'reserve'))
)
BEGIN
  INSERT INTO preparation_assignment_refreshes (raid_id, boss, revision, attempts, next_attempt_at, last_error, updated_at)
  SELECT pt.raid_id, pt.boss, 1, 0, NULL, NULL, COALESCE(NEW.left_at, NEW.rank_set_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  FROM assignments AS a
  JOIN prep_boss_threads AS pt ON pt.raid_id = a.raid_id AND pt.boss = a.boss
  JOIN prep_briefs AS pb ON pb.raid_id = a.raid_id
  JOIN raids AS r ON r.id = a.raid_id AND r.status <> 'cancelled'
  JOIN signups AS s ON s.raid_id = a.raid_id AND s.member_id = a.member_id AND s.state IN ('in', 'late', 'reserve')
  WHERE a.member_id = NEW.id AND a.role_text IS NOT NULL
  ON CONFLICT(raid_id, boss) DO UPDATE SET
    revision = preparation_assignment_refreshes.revision + 1,
    attempts = 0,
    next_attempt_at = NULL,
    last_error = NULL,
    updated_at = excluded.updated_at;
END;
