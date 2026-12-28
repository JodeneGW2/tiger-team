-- Guild roster review. An officer's addon sends the character names of the complete in-game Tiger Team roster as a
-- `guild_roster` event (addon/SYNC.md). The bot stores the event in addon_events like every event. It then compares the
-- names with the characters that members have linked. A member who is in Discord and has no linked character on the
-- roster gets an open flag, and the officers channel gets one private notice. Nothing else changes: no rank, no archive,
-- no sign-up and no loot record. A flag closes by itself when a later scan has one of the member's characters.

-- What the bot did with each event. A row is written once. An event without a row is pending for 48 hours.
CREATE TABLE guild_roster_events (
  event_id   TEXT PRIMARY KEY REFERENCES addon_events(event_id),
  outcome    TEXT NOT NULL CHECK (outcome IN ('applied', 'older', 'stale', 'wrong_guild', 'incomplete', 'not_allowed')),
  decided_at TEXT NOT NULL
);

-- The newest scan that was applied, as one row. A scan that is not newer changes nothing, so a repeat or an old file is harmless.
CREATE TABLE guild_roster_scan (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  scan_at  INTEGER NOT NULL,
  event_id TEXT NOT NULL REFERENCES addon_events(event_id)
);

-- One row for each mismatch. missing lists the member's active character names that the scan did not have.
-- opened_event_id is the scan that opened it, and the officers notice is keyed by it. noticed_at is when that notice was queued.
-- resolved_by is 'seen' (a later scan has one of their characters) or 'gone' (the member left or has no active character).
-- A resolved flag that had a notice gets a short second notice (resolved_noticed_at). A new mismatch later opens a new row.
CREATE TABLE guild_roster_flags (
  id                  INTEGER PRIMARY KEY,
  member_id           TEXT NOT NULL REFERENCES members(id),
  missing             TEXT NOT NULL CHECK (json_valid(missing) AND json_type(missing) = 'array'),
  opened_at           TEXT NOT NULL,
  opened_event_id     TEXT NOT NULL REFERENCES addon_events(event_id),
  noticed_at          TEXT,
  resolved_at         TEXT,
  resolved_event_id   TEXT REFERENCES addon_events(event_id),
  resolved_by         TEXT CHECK (resolved_by IN ('seen', 'gone')),
  resolved_noticed_at TEXT,
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL))
);
CREATE UNIQUE INDEX uq_guild_roster_flags_open ON guild_roster_flags(member_id) WHERE resolved_at IS NULL;

CREATE INDEX idx_addon_events_guild_roster ON addon_events(received_at)
  WHERE kind = 'guild_roster' AND valid = 1;
