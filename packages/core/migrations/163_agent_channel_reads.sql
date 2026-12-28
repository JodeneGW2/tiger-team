-- Per-run channel read budget and call results for `read_channel_context` and `search_channel_messages`.
-- Each run gets at most three slots, sharing 6,000 bytes and the union of `seen_ids` across separate tool-API HTTP calls.
CREATE TABLE agent_channel_reads (
  request_id  TEXT NOT NULL,
  call_id     TEXT NOT NULL,
  request_key TEXT NOT NULL,
  slot        INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 3),
  owner       TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  used_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= 6000),
  seen_ids    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(seen_ids)),
  result      TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at  TEXT NOT NULL,
  PRIMARY KEY (request_id, call_id),
  UNIQUE (request_id, slot)
);

CREATE INDEX idx_agent_channel_reads_age ON agent_channel_reads(created_at);
