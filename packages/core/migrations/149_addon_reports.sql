-- Addon bug report dispatch. The cloud standby sends each report and retries it. A row is claimed before the send: `owner` and
-- `lease_until` say who sends it, and a claim whose lease has passed can be taken by another sender. Only the owner completes or
-- releases a row. The report text is still not stored.
-- States: pending (send it), sent, limited (over the rate limit, never sent), failed (no later try can work).
CREATE TABLE addon_reports (
  message_id  TEXT PRIMARY KEY,
  author_id   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'limited', 'failed')),
  owner       TEXT,
  lease_until TEXT,
  retry_until TEXT,
  CHECK ((owner IS NULL) = (lease_until IS NULL)),
  CHECK (state = 'pending' OR owner IS NULL)
);
CREATE INDEX addon_reports_recent ON addon_reports (created_at);
