ALTER TABLE raids ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE raids ADD COLUMN cancel_reason TEXT;
ALTER TABLE raids ADD COLUMN cancelled_by TEXT REFERENCES members(id);
ALTER TABLE raids ADD COLUMN cancelled_at TEXT;
ALTER TABLE raids ADD COLUMN roster_discord_message TEXT;

CREATE TABLE raid_roster_proposals (
  id             TEXT PRIMARY KEY,
  raid_id        INTEGER NOT NULL REFERENCES raids(id),
  created_by     TEXT NOT NULL REFERENCES members(id),
  status         TEXT NOT NULL CHECK (status IN ('draft', 'confirmed', 'superseded')),
  expires_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  confirmed_by   TEXT REFERENCES members(id),
  confirmed_at   TEXT,
  discord_message TEXT,
  UNIQUE (id, raid_id)
);
CREATE INDEX idx_raid_roster_proposals_raid ON raid_roster_proposals(raid_id, status, created_at);
CREATE UNIQUE INDEX idx_raid_roster_proposals_open
  ON raid_roster_proposals(raid_id)
  WHERE status = 'draft';

CREATE TABLE raid_roster_proposal_members (
  proposal_id TEXT NOT NULL REFERENCES raid_roster_proposals(id) ON DELETE CASCADE,
  raid_id     INTEGER NOT NULL REFERENCES raids(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  character_id INTEGER NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('tank', 'healer', 'melee', 'ranged')),
  seat_kind   TEXT NOT NULL CHECK (seat_kind IN ('main', 'reserve')),
  seat_order  INTEGER NOT NULL,
  expected_state TEXT NOT NULL,
  expected_updated_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, member_id),
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);
CREATE INDEX idx_raid_roster_proposal_members_raid
  ON raid_roster_proposal_members(raid_id, proposal_id, seat_kind, role, seat_order);

-- Short opaque references in signed Discord controls point at these rows. The
-- payload contains only a proposal id; free text and member names stay in D1.
CREATE TABLE raid_command_actions (
  id          TEXT PRIMARY KEY,
  actor_id    TEXT NOT NULL REFERENCES members(id),
  proposal_id TEXT NOT NULL REFERENCES raid_roster_proposals(id) ON DELETE CASCADE,
  action      TEXT NOT NULL CHECK (action IN ('swap', 'confirm')),
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX idx_raid_command_actions_expiry
  ON raid_command_actions(actor_id, expires_at, consumed_at);
