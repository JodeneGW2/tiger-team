CREATE TABLE wcl_query_calls (
  request_id TEXT NOT NULL,
  query_key TEXT NOT NULL,
  call_id TEXT,
  created_at TEXT NOT NULL,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  PRIMARY KEY (request_id, query_key)
);

CREATE INDEX idx_wcl_query_calls_age ON wcl_query_calls(created_at);
