-- Store call receipts for loot item reviews and season mappings so a retried
-- call returns its first committed result without overwriting a newer change.
-- Calls without a call key and calls from an older Worker keep working without
-- a receipt row. Rollback to a pre-185 Worker leaves this table unused.
CREATE TABLE qm_item_review_calls (
  member_id   TEXT NOT NULL REFERENCES members(id),
  kind        TEXT NOT NULL CHECK (kind IN ('review', 'season')),
  call_key    TEXT NOT NULL CHECK (length(trim(call_key)) > 0 AND length(call_key) <= 128),
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  created_at  TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  PRIMARY KEY (member_id, kind, call_key)
);
CREATE INDEX idx_qm_item_review_calls_created ON qm_item_review_calls(created_at);
