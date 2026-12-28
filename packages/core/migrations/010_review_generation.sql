ALTER TABLE reviews ADD COLUMN generation_source TEXT
  CHECK (generation_source IN ('ai', 'fallback'));
ALTER TABLE reviews ADD COLUMN generation_error TEXT
  CHECK (generation_error IN ('request_failed', 'invalid_response'));
