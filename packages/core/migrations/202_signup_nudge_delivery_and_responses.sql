CREATE TABLE raid_member_responses (
  raid_id INTEGER NOT NULL REFERENCES raids(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'away')),
  decision_seq INTEGER CHECK (decision_seq IS NULL OR decision_seq > 0),
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id)
);

CREATE TABLE legacy_raid_signup_receipts (
  raid_id INTEGER NOT NULL REFERENCES raids(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  outcome TEXT NOT NULL,
  placement TEXT CHECK (placement IS NULL OR placement IN ('confirmed', 'waiting')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, member_id, operation_id)
);

ALTER TABLE raids ADD COLUMN signup_closes_at TEXT;

ALTER TABLE signup_nudges ADD COLUMN dm_channel_id TEXT;
ALTER TABLE signup_nudges ADD COLUMN result_ref TEXT;
ALTER TABLE signup_nudges ADD COLUMN claim_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE signup_nudges ADD COLUMN claimed_at TEXT;
ALTER TABLE signup_nudges ADD COLUMN next_attempt_at TEXT;
ALTER TABLE signup_nudges ADD COLUMN schedule_version INTEGER;

CREATE INDEX signup_nudges_sending_idx ON signup_nudges (state, claimed_at) WHERE state = 'sending';
CREATE INDEX signup_nudges_ref_idx ON signup_nudges (raid_id, result_ref) WHERE result_ref IS NOT NULL;

INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
SELECT s.raid_id, s.member_id, 'away', s.event_decision_seq, 'migration', s.updated_at
FROM signups AS s
JOIN raids AS r ON r.id = s.raid_id
JOIN members AS m ON m.id = s.member_id
WHERE s.state = 'out' AND s.roster_omitted_at IS NOT s.updated_at;

INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
SELECT s.raid_id, s.member_id, 'pending', NULL, 'roster', s.updated_at
FROM signups AS s
JOIN raids AS r ON r.id = s.raid_id
JOIN members AS m ON m.id = s.member_id
WHERE r.is_optional = 0
  AND s.state = 'in'
  AND s.event_decision_seq IS NULL
  AND (
    EXISTS (
      SELECT 1
      FROM raid_roster_proposals AS rp
      JOIN raid_roster_proposal_members AS pm ON pm.proposal_id = rp.id
      WHERE rp.raid_id = s.raid_id
        AND rp.status = 'confirmed'
        AND pm.member_id = s.member_id
        AND pm.expected_state = 'none'
        AND rp.confirmed_at = s.updated_at
    )
    OR (r.event_moved_at IS NOT NULL AND s.updated_at = r.event_moved_at)
  );

INSERT OR IGNORE INTO raid_member_responses (raid_id, member_id, state, decision_seq, source, updated_at)
SELECT s.raid_id, s.member_id, 'confirmed', s.event_decision_seq, 'migration', s.updated_at
FROM signups AS s
JOIN raids AS r ON r.id = s.raid_id
JOIN members AS m ON m.id = s.member_id
WHERE s.state IN ('in', 'late')
  OR (s.state = 'reserve' AND s.event_place LIKE '%:waiting');
