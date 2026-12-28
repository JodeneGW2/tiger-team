-- The last poll that read the feed and saved it. A feed block or outage raises an alert only after a day without one.
-- Existing installs start at the migration time, so the first block gets a full day.
ALTER TABLE patchbot_state ADD COLUMN last_success_at TEXT;
UPDATE patchbot_state SET last_success_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1;
