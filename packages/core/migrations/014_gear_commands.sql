-- Gear commands need human-readable item names. Existing rows retain their
-- numeric ID when one is known; manual rows use NULL rather than a fabricated ID.
DROP INDEX IF EXISTS idx_loot_raid;
DROP INDEX IF EXISTS idx_loot_character;

ALTER TABLE wishlists RENAME TO wishlists_legacy;
CREATE TABLE wishlists (
  character_id  INTEGER NOT NULL,
  member_id     TEXT NOT NULL,
  item_id       INTEGER,
  item_name     TEXT NOT NULL,
  item_url      TEXT,
  boss          TEXT,
  slot          TEXT,
  priority      INTEGER NOT NULL,
  upgrade_tier  TEXT NOT NULL DEFAULT 'moderate',
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (character_id, item_name),
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);
INSERT INTO wishlists (
  character_id, member_id, item_id, item_name, item_url, boss, slot,
  priority, upgrade_tier, updated_at
)
SELECT character_id, member_id, item_id, item_name, item_url, NULL, slot,
       priority, upgrade_tier, updated_at
FROM wishlists_legacy;
DELETE FROM wishlists
WHERE rowid NOT IN (
  SELECT MAX(rowid) FROM wishlists GROUP BY character_id, lower(item_name)
);
DROP TABLE wishlists_legacy;

ALTER TABLE loot RENAME TO loot_legacy;
CREATE TABLE loot (
  id              INTEGER PRIMARY KEY,
  raid_id         INTEGER NOT NULL REFERENCES raids(id),
  character_id    INTEGER NOT NULL REFERENCES characters(id),
  item_id         INTEGER,
  item_name       TEXT NOT NULL,
  boss            TEXT,
  awarded_by      TEXT NOT NULL REFERENCES members(id),
  reason          TEXT,
  awarded_at      TEXT NOT NULL,
  interaction_id  TEXT,
  review_post_ref TEXT
);
INSERT INTO loot (
  id, raid_id, character_id, item_id, item_name, boss, awarded_by,
  reason, awarded_at, interaction_id, review_post_ref
)
SELECT id, raid_id, character_id, item_id, item_name, NULL, awarded_by,
       reason, awarded_at, NULL, NULL
FROM loot_legacy;
DROP TABLE loot_legacy;

CREATE INDEX idx_wishlists_member ON wishlists(member_id, priority, item_name);
CREATE UNIQUE INDEX idx_wishlists_character_item_ci
  ON wishlists(character_id, lower(item_name));
CREATE INDEX idx_loot_raid ON loot(raid_id);
CREATE INDEX idx_loot_character ON loot(character_id);
CREATE UNIQUE INDEX idx_loot_interaction ON loot(interaction_id)
  WHERE interaction_id IS NOT NULL;

CREATE TABLE bis_lists (
  id          INTEGER PRIMARY KEY,
  class       TEXT NOT NULL,
  spec        TEXT NOT NULL,
  phase       TEXT NOT NULL,
  version     INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'retired')),
  kb_doc_id   TEXT NOT NULL REFERENCES kb_docs(id),
  approved_by TEXT REFERENCES members(id),
  created_at  TEXT NOT NULL,
  UNIQUE (class, spec, phase, version)
);
CREATE INDEX idx_bis_lists_lookup ON bis_lists(class, spec, phase, status, version);

CREATE TABLE bis_items (
  list_id   INTEGER NOT NULL REFERENCES bis_lists(id) ON DELETE CASCADE,
  slot      TEXT NOT NULL,
  rank      INTEGER NOT NULL,
  item_id   INTEGER,
  item_name TEXT NOT NULL,
  item_url  TEXT,
  source    TEXT NOT NULL,
  PRIMARY KEY (list_id, slot, rank)
);
CREATE INDEX idx_bis_items_list ON bis_items(list_id, slot, rank);

-- Delivery rows are actor-independent follow-ups. They keep Discord and deploy
-- retries tied to an opaque interaction or loot row after the award commits.
CREATE TABLE gear_deliveries (
  key            TEXT PRIMARY KEY,
  interaction_id TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('candidate', 'loot-review', 'deploy')),
  actor_id       TEXT NOT NULL,
  loot_id        INTEGER REFERENCES loot(id),
  payload        TEXT NOT NULL,
  thread_ref     TEXT,
  result_ref     TEXT,
  state          TEXT NOT NULL CHECK (state IN ('pending', 'waiting', 'sent')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_gear_deliveries_interaction_kind
  ON gear_deliveries(interaction_id, kind);
CREATE INDEX idx_gear_deliveries_pending
  ON gear_deliveries(state, kind, updated_at);
