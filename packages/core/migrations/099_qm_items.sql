-- Loot items that the Quartermaster knows (loot rules 31 and 33). The bot learns
-- each new drop from the writer's loot_seen event after a raid. An officer
-- reviews it after the raid: ordinary or prized. A change applies from the next
-- raid, because each raid freezes its prized list 30 minutes before the start.
-- item_id is null only for a name that an officer added before the item was
-- ever seen. The first drop with that name gives the row its item_id.
CREATE TABLE qm_items (
  id             INTEGER PRIMARY KEY,
  item_id        INTEGER,
  name           TEXT NOT NULL COLLATE NOCASE,
  quality        INTEGER CHECK (quality IS NULL OR quality BETWEEN 0 AND 7),
  status         TEXT NOT NULL DEFAULT 'unreviewed' CHECK (status IN ('unreviewed', 'ordinary', 'prized')),
  -- The loot season of the item. With one season in the records, a new item uses it at once (rule 31).
  season_id      INTEGER REFERENCES qm_seasons(id),
  first_raid_id  INTEGER REFERENCES raids(id),
  first_boss     TEXT,
  first_seen_at  TEXT,
  reviewed_by    TEXT REFERENCES members(id),
  reviewed_at    TEXT
);
CREATE UNIQUE INDEX idx_qm_items_item_id ON qm_items(item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX idx_qm_items_name ON qm_items(name) WHERE item_id IS NULL;
CREATE INDEX idx_qm_items_status ON qm_items(status);

-- The revision of the prized list. It grows each time the set of prized entries changes.
CREATE TABLE qm_prized_revision (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  revision    INTEGER NOT NULL CHECK (revision >= 0),
  changed_at  TEXT NOT NULL
);

INSERT INTO qm_items (name, status, first_seen_at, reviewed_by, reviewed_at)
  SELECT item_name, 'prized', added_at, added_by, added_at FROM qm_prized_items;

INSERT INTO qm_prized_revision (id, revision, changed_at)
  SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM qm_prized_items) THEN 1 ELSE 0 END, '1970-01-01T00:00:00.000Z';

DROP TABLE qm_prized_items;
