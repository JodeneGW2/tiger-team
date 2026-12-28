-- What a member tells the bot about themselves. Only that member's own answers read it.
CREATE TABLE member_memory (
  id                INTEGER PRIMARY KEY,
  member_id         TEXT NOT NULL REFERENCES members(id),
  text              TEXT NOT NULL,
  source_request_id TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  last_used_at      TEXT NOT NULL
);
CREATE INDEX member_memory_member ON member_memory(member_id, last_used_at);
