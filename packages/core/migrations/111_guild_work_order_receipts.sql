-- Work order retries and restored saves.
--
-- content_digest is the digest of what a create request asked for. The replay
-- key of a create is the same key for the same request, so a request key that
-- comes again with other content is a different request that reuses the key,
-- for example from a save that was restored from an older copy. D1 refuses it
-- instead of returning the first order as if it were the answer. An order from
-- before this column has no digest and keeps the old rule.
ALTER TABLE guild_work_orders ADD COLUMN content_digest TEXT;

-- One row for each action (claim, ready, complete, cancel, release) that a
-- member sent with a command id and that changed an order. The row is written in
-- the same transaction as the guarded change, so a retry of a lost reply finds
-- the row and returns the first result instead of a refusal of its own
-- success. A refused action writes no row. token ties the guarded change to the
-- one request that wrote the row, so a retry can never apply the change twice.
CREATE TABLE guild_work_order_actions (
  member_id   TEXT NOT NULL REFERENCES members(id),
  command_id  TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('claim', 'ready', 'complete', 'cancel', 'release')),
  order_id    TEXT NOT NULL REFERENCES guild_work_orders(id),
  token       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (member_id, command_id)
);

CREATE INDEX idx_guild_work_order_actions_created ON guild_work_order_actions(created_at);
