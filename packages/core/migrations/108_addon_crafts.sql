CREATE TABLE addon_character_crafts (
  character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  profession TEXT NOT NULL,
  skill INTEGER,
  max_skill INTEGER,
  scanned_at INTEGER NOT NULL DEFAULT 0,
  hash TEXT,
  recipes_scanned_at INTEGER NOT NULL DEFAULT 0,
  recipes_hash TEXT,
  removed_at INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (character_id, profession),
  CHECK ((skill IS NULL AND max_skill IS NULL) OR
    (skill IS NOT NULL AND max_skill IS NOT NULL AND 0 <= skill AND skill <= max_skill AND max_skill <= 2000))
);

CREATE TABLE addon_learned_recipes (
  character_id INTEGER NOT NULL,
  profession TEXT NOT NULL,
  recipe_key TEXT NOT NULL,
  recipe_name TEXT NOT NULL,
  item_name TEXT,
  item_id INTEGER CHECK (item_id > 0),
  recipe_id INTEGER CHECK (recipe_id > 0),
  category TEXT,
  PRIMARY KEY (character_id, profession, recipe_key),
  FOREIGN KEY (character_id, profession) REFERENCES addon_character_crafts(character_id, profession) ON DELETE CASCADE
);

CREATE INDEX idx_addon_crafts_profession ON addon_character_crafts(profession, character_id);
CREATE INDEX idx_addon_recipes_name ON addon_learned_recipes(recipe_name COLLATE NOCASE, character_id);
CREATE INDEX idx_addon_recipes_item_name ON addon_learned_recipes(item_name COLLATE NOCASE, character_id);
CREATE INDEX idx_addon_recipes_item_id ON addon_learned_recipes(item_id) WHERE item_id IS NOT NULL;
CREATE INDEX idx_addon_recipes_recipe_id ON addon_learned_recipes(recipe_id) WHERE recipe_id IS NOT NULL;

-- The guarded receipt insert supplies character_id only for a live match.
-- NEW.payload retains the input during this trigger. The saved row keeps the receipt.
CREATE TRIGGER project_addon_craft AFTER INSERT ON addon_events
WHEN NEW.kind = 'crafts' AND NEW.valid = 1 AND json_type(NEW.payload, '$.character_id') = 'integer'
BEGIN
  UPDATE addon_events
  SET payload = CASE WHEN EXISTS (
    SELECT 1 FROM addon_character_crafts AS p
    WHERE (p.character_id, p.profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
      AND ((NEW.payload ->> '$.op' = 'rank' AND p.scanned_at = NEW.payload ->> '$.scanned_at' AND p.hash <> NEW.payload ->> '$.hash')
        OR (NEW.payload ->> '$.op' = 'book' AND p.recipes_scanned_at = NEW.payload ->> '$.scanned_at' AND p.recipes_hash <> NEW.payload ->> '$.hash'))
  ) THEN json_set(NEW.payload -> '$.receipt', '$.reason', 'observation_conflict')
  ELSE NEW.payload -> '$.receipt' END
  WHERE event_id = NEW.event_id;

  INSERT INTO addon_character_crafts (character_id, profession, updated_at)
  VALUES (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession', NEW.received_at)
  ON CONFLICT (character_id, profession) DO NOTHING;

  DELETE FROM addon_learned_recipes
  WHERE (character_id, profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
    AND EXISTS (
      SELECT 1 FROM addon_character_crafts AS p
      WHERE (p.character_id, p.profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
        AND NEW.payload ->> '$.scanned_at' > p.removed_at
        AND ((NEW.payload ->> '$.op' = 'book' AND NEW.payload ->> '$.scanned_at' > p.recipes_scanned_at)
          OR (NEW.payload ->> '$.op' = 'remove' AND NEW.payload ->> '$.scanned_at' >= p.recipes_scanned_at))
    );

  UPDATE addon_character_crafts
  SET recipes_scanned_at = NEW.payload ->> '$.scanned_at', recipes_hash = NEW.payload ->> '$.hash', updated_at = NEW.received_at
  WHERE (character_id, profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
    AND NEW.payload ->> '$.op' = 'book' AND NEW.payload ->> '$.scanned_at' > MAX(recipes_scanned_at, removed_at);

  INSERT INTO addon_learned_recipes (character_id, profession, recipe_key, recipe_name, item_name, item_id, recipe_id, category)
  SELECT NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession', r.value ->> '$.recipe_key', r.value ->> '$.recipe_name',
    r.value ->> '$.item_name', r.value ->> '$.item_id', r.value ->> '$.recipe_id', r.value ->> '$.category'
  FROM json_each(NEW.payload, '$.recipes') AS r WHERE changes() = 1;

  UPDATE addon_character_crafts
  SET skill = NEW.payload ->> '$.skill', max_skill = NEW.payload ->> '$.max_skill', scanned_at = NEW.payload ->> '$.scanned_at',
    hash = NEW.payload ->> '$.hash', updated_at = NEW.received_at
  WHERE (character_id, profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
    AND NEW.payload ->> '$.op' = 'rank' AND NEW.payload ->> '$.scanned_at' > MAX(scanned_at, removed_at);

  UPDATE addon_character_crafts
  SET removed_at = NEW.payload ->> '$.scanned_at',
    skill = CASE WHEN scanned_at > NEW.payload ->> '$.scanned_at' THEN skill END,
    max_skill = CASE WHEN scanned_at > NEW.payload ->> '$.scanned_at' THEN max_skill END,
    hash = CASE WHEN scanned_at > NEW.payload ->> '$.scanned_at' THEN hash END,
    scanned_at = CASE WHEN scanned_at > NEW.payload ->> '$.scanned_at' THEN scanned_at ELSE 0 END,
    recipes_hash = CASE WHEN recipes_scanned_at > NEW.payload ->> '$.scanned_at' THEN recipes_hash END,
    recipes_scanned_at = CASE WHEN recipes_scanned_at > NEW.payload ->> '$.scanned_at' THEN recipes_scanned_at ELSE 0 END,
    updated_at = NEW.received_at
  WHERE (character_id, profession) = (NEW.payload ->> '$.character_id', NEW.payload ->> '$.profession')
    AND NEW.payload ->> '$.op' = 'remove' AND NEW.payload ->> '$.scanned_at' > removed_at;
END;
