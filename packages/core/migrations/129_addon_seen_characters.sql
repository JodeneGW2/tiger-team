-- The in-game characters that a member's own addon reported (talent and craft uploads), one row for each name, whether or not the
-- roster has it. The bot fixes a wrong roster name from these rows and lists the rest for officers (roster-names.ts).
-- `name_key` is the folded name (src/name-fold.ts); `name` is the text the game gave; `class` is a lower case class token, or NULL
-- when only craft scans named the character.
CREATE TABLE addon_seen_characters (
  member_id TEXT NOT NULL REFERENCES members(id),
  name_key  TEXT NOT NULL,
  name      TEXT NOT NULL,
  class     TEXT,
  PRIMARY KEY (member_id, name_key)
);
