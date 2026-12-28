-- The worn items that the addon read for a character (addon/SYNC.md, "Character gear"). It is evidence for the assistant's answers
-- about enchants and gear. Nothing in it changes characters, loot or a spec.
-- One row for each character. `items` is JSON: [{"slot":5,"item_id":1,"item_name":"Chestplate","quality":4,"enchant_id":0,
-- "enchant_name":null,"can_enchant":true,"missing_enchant":true}, ...] with one row for each worn item, in slot order. An empty
-- array is a complete scan of a character with nothing worn. The addon decides which slots take an enchant.
CREATE TABLE character_gear (
  character_id INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  scanned_at INTEGER NOT NULL CHECK (scanned_at >= 1000000000),
  items TEXT NOT NULL CHECK (json_valid(items) AND json_type(items) = 'array'),
  received_at TEXT NOT NULL
);
