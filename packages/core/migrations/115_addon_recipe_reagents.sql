-- Recipe reagents from the shared in-game craft scans. The addon reads the
-- required reagents of each recipe in the game (Client.get_recipe_reagents),
-- keeps them once per recipe ID, and the member watcher sends them with the
-- recipes of a book (the optional "reagents" field, SYNC.md). The reagents are
-- not part of the observation hash.
--
-- One row for each recipe ID: the newest scan wins. reagents is a JSON array
-- of 1 to 12 objects { item_id?, name, count } with count 1 to 100, checked
-- before the insert. member_id is the member whose verified scan gave the row.
CREATE TABLE addon_recipe_reagents (
  recipe_id    INTEGER PRIMARY KEY CHECK (recipe_id BETWEEN 1 AND 2147483647),
  profession   TEXT NOT NULL,
  recipe_name  TEXT NOT NULL,
  item_name    TEXT,
  reagents     TEXT NOT NULL CHECK (json_valid(reagents) AND json_array_length(reagents) BETWEEN 1 AND 12),
  observed_at  INTEGER NOT NULL,
  member_id    TEXT NOT NULL
);

CREATE INDEX idx_addon_recipe_reagents_recipe ON addon_recipe_reagents(recipe_name COLLATE NOCASE);

CREATE INDEX idx_addon_recipe_reagents_item ON addon_recipe_reagents(item_name COLLATE NOCASE);
