-- A search reserves one page before it calls WCL. Only codes returned to this run can open a report.
CREATE TABLE wcl_search_pages (
  id INTEGER PRIMARY KEY,
  request_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('guild', 'public')),
  codes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(codes)),
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_wcl_search_run ON wcl_search_pages(request_id);
CREATE INDEX idx_wcl_search_expiry ON wcl_search_pages(expires_at);
