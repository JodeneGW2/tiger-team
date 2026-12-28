-- The raider update key (addon/SYNC.md, "Update key"). The first install of a
-- raider returns a long-lived key with the ready poll. The installer keeps it
-- on the PC and uses it to read raider-latest and the raider downloads with no
-- browser. It is not a sync token and reads nothing else. Only the SHA-256 hash
-- of the key is stored. A key stops working when its member leaves the guild.
CREATE TABLE addon_update_keys (
  key_hash      TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id),
  install_name  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_used_at  TEXT
);
CREATE INDEX idx_addon_update_keys_member ON addon_update_keys(member_id, install_name);
