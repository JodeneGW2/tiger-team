-- Public search receipts also reserve the cost before a provider call.
CREATE TABLE web_search_requests (
  request_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('forever', 'wowhead', 'general')),
  requester_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  paid INTEGER NOT NULL CHECK (paid IN (0, 1)),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  PRIMARY KEY (request_id, scope)
);
CREATE INDEX web_search_requests_time ON web_search_requests(created_at);
CREATE INDEX web_search_requests_member_time ON web_search_requests(requester_id, created_at);
