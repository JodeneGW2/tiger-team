-- Published Legendary assignments (loot rule 32). Officers publish an
-- assignment (item, member) before a raid. The raid loot snapshot freezes the
-- active rows 30 minutes before the start, and an officer cannot assign during a
-- raid. An assigned Legendary is outside the ledgers: no claim window, no credit
-- change, no turn change. A row is never deleted: a revoked row keeps its time.
CREATE TABLE qm_assignments (
  id            INTEGER PRIMARY KEY,
  -- The item_id when known. A name alone also matches (addon/SYNC.md, "assignments").
  item_id       INTEGER CHECK (item_id IS NULL OR item_id > 0),
  item_name     TEXT NOT NULL COLLATE NOCASE,
  member_id     TEXT NOT NULL REFERENCES members(id),
  published_by  TEXT NOT NULL REFERENCES members(id),
  published_at  TEXT NOT NULL,
  revoked_by    TEXT REFERENCES members(id),
  revoked_at    TEXT
);
CREATE INDEX idx_qm_assignments_active ON qm_assignments(revoked_at, id);

-- addon_awards gets the kind of the award and the outcome held: an assigned
-- Legendary whose member was not in the raid group is held for that member.
-- SQLite cannot change a CHECK, so the table is rebuilt with its rows.
CREATE TABLE addon_awards_new (
  slot_key          TEXT PRIMARY KEY,
  raid_id           INTEGER NOT NULL REFERENCES raids(id),
  ord               INTEGER NOT NULL,
  item_id           INTEGER NOT NULL,
  item_name         TEXT NOT NULL,
  boss              TEXT NOT NULL,
  ledger            TEXT,
  winner_name       TEXT,
  winner_member_id  TEXT REFERENCES members(id),
  state             TEXT NOT NULL CHECK (state IN ('delivered', 'unclaimed', 'conflict', 'undelivered', 'held')),
  drop_id           INTEGER REFERENCES qm_drops(id),
  revision_before   INTEGER,
  revision_after    INTEGER,
  note              TEXT,
  settled_at        TEXT NOT NULL,
  claims            TEXT,
  kind              TEXT NOT NULL DEFAULT 'claim' CHECK (kind IN ('claim', 'assigned'))
);
INSERT INTO addon_awards_new (slot_key, raid_id, ord, item_id, item_name, boss, ledger, winner_name, winner_member_id, state, drop_id, revision_before, revision_after, note, settled_at, claims)
  SELECT slot_key, raid_id, ord, item_id, item_name, boss, ledger, winner_name, winner_member_id, state, drop_id, revision_before, revision_after, note, settled_at, claims FROM addon_awards;
DROP TABLE addon_awards;
ALTER TABLE addon_awards_new RENAME TO addon_awards;
CREATE INDEX idx_addon_awards_raid ON addon_awards(raid_id, ord);
