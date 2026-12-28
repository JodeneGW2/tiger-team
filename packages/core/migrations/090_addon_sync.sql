-- The Quartermaster addon sync (addon/SYNC.md). A loot master links one device
-- with a short code from Discord. The device uploads the addon's events. Only
-- the SHA-256 hash of a code or a token is stored.
CREATE TABLE addon_link_codes (
  code_hash   TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

-- Request counts of POST /api/addon/link. bucket_hash is the SHA-256 hash of
-- the window and the client address, or of the window only for the total.
CREATE TABLE addon_link_rates (
  bucket_hash  TEXT PRIMARY KEY,
  requests     INTEGER NOT NULL,
  expires_at   TEXT NOT NULL
);

CREATE TABLE addon_devices (
  id            TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  token_hash    TEXT NOT NULL UNIQUE,
  install_name  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT,
  revoked_at    TEXT
);
CREATE INDEX idx_addon_devices_member ON addon_devices(member_id);

-- Evidence. One row per addon event, written once by POST /api/addon/sync and
-- never changed. event_id is install_id:seq, so a resend is ignored. valid is 0
-- for an event the bot could not read; it is kept so the acked sequence moves.
-- raid_id is the raid whose window held the event's time when it was stored.
CREATE TABLE addon_events (
  event_id     TEXT PRIMARY KEY,
  device_id    TEXT NOT NULL REFERENCES addon_devices(id),
  install_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  at           INTEGER NOT NULL,
  payload      TEXT NOT NULL,
  valid        INTEGER NOT NULL CHECK (valid IN (0, 1)),
  raid_id      INTEGER REFERENCES raids(id),
  received_at  TEXT NOT NULL,
  UNIQUE (install_id, seq)
);
CREATE INDEX idx_addon_events_raid ON addon_events(raid_id, kind, at);

-- Settlement. One row per raid that has evidence. Only the settlement job
-- writes it after the first upload. state: collecting (evidence can still
-- change the result) or settled (every award has an outcome and the summary is
-- queued). base_revision is the ledger revision that the addon used;
-- expected_revision is the revision that the last booked award of this raid
-- left. A run holds lease_token until lease_until. Each commit of a run first
-- sets commit_token through a guarded update; every later write of the commit
-- requires it, so a run that lost its lease, or a stale revision, writes nothing.
CREATE TABLE addon_raid_settlements (
  raid_id            INTEGER PRIMARY KEY REFERENCES raids(id),
  state              TEXT NOT NULL DEFAULT 'collecting' CHECK (state IN ('collecting', 'settled')),
  last_upload_at     TEXT NOT NULL,
  base_revision      INTEGER,
  expected_revision  INTEGER,
  lease_token        TEXT,
  lease_until        TEXT,
  commit_token       TEXT,
  settled_at         TEXT,
  updated_at         TEXT NOT NULL
);

-- The outcome of one loot slot. The settlement writes the row once, in the same
-- batch as the ledger change (delivered) or the officer note (conflict,
-- undelivered). state: delivered (booked), unclaimed (nobody claimed it, no
-- ledger change), conflict (not booked, an officer checks it), undelivered (no
-- delivery to the winner was seen by the deadline, not booked).
CREATE TABLE addon_awards (
  slot_key          TEXT PRIMARY KEY,
  raid_id           INTEGER NOT NULL REFERENCES raids(id),
  ord               INTEGER NOT NULL,
  item_id           INTEGER NOT NULL,
  item_name         TEXT NOT NULL,
  boss              TEXT NOT NULL,
  ledger            TEXT,
  winner_name       TEXT,
  winner_member_id  TEXT REFERENCES members(id),
  state             TEXT NOT NULL CHECK (state IN ('delivered', 'unclaimed', 'conflict', 'undelivered')),
  drop_id           INTEGER REFERENCES qm_drops(id),
  revision_before   INTEGER,
  revision_after    INTEGER,
  note              TEXT,
  settled_at        TEXT NOT NULL
);
CREATE INDEX idx_addon_awards_raid ON addon_awards(raid_id, ord);

-- An officer's record always wins over an addon record.
ALTER TABLE attendance ADD COLUMN source TEXT NOT NULL DEFAULT 'officer' CHECK (source IN ('officer', 'addon'));

-- One drop for each loot slot that the settlement booked.
ALTER TABLE qm_drops ADD COLUMN slot_key TEXT;
ALTER TABLE qm_drops ADD COLUMN item_id INTEGER;
CREATE UNIQUE INDEX idx_qm_drops_slot_key ON qm_drops(slot_key) WHERE slot_key IS NOT NULL;

-- A delivery that the addon saw in the game has its own evidence value.
CREATE TABLE qm_delivery_receipts_new (
  drop_id                   INTEGER PRIMARY KEY REFERENCES qm_drops(id),
  proposal_revision         INTEGER NOT NULL,
  ledger_revision           INTEGER NOT NULL,
  loot_id                   INTEGER NOT NULL UNIQUE REFERENCES loot(id),
  recorded_by               TEXT NOT NULL REFERENCES members(id),
  recorded_at               TEXT NOT NULL,
  evidence                  TEXT NOT NULL CHECK (evidence IN ('operator_attested', 'addon_observed'))
);
INSERT INTO qm_delivery_receipts_new (drop_id, proposal_revision, ledger_revision, loot_id, recorded_by, recorded_at, evidence)
  SELECT drop_id, proposal_revision, ledger_revision, loot_id, recorded_by, recorded_at, evidence FROM qm_delivery_receipts;
DROP TABLE qm_delivery_receipts;
ALTER TABLE qm_delivery_receipts_new RENAME TO qm_delivery_receipts;
