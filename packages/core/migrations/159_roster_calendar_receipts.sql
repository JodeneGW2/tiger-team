-- A matching calendar cache tag proves receipt, not a file write or an in-game move.
CREATE TABLE roster_calendar_receipts (
  proposal_id TEXT NOT NULL REFERENCES raid_roster_proposals(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  received_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, member_id)
);
