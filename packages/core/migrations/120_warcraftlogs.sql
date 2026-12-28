-- Warcraft Logs (docs/warcraftlogs-design.md). One public guild report for each raid, a short cache of what the API returned,
-- and the one budget row that counts the points of the hour.

-- The link of a raid to its report. A report links to one raid only. "manual" is a link of an officer, "discovered" is a link that the bot found.
CREATE TABLE raid_wcl_reports (
  raid_id     INTEGER PRIMARY KEY REFERENCES raids(id) ON DELETE CASCADE,
  report_code TEXT NOT NULL UNIQUE CHECK (length(report_code) BETWEEN 8 AND 32 AND report_code NOT GLOB '*[^A-Za-z0-9]*'),
  link_method TEXT NOT NULL CHECK (link_method IN ('manual', 'discovered')),
  linked_by   TEXT NOT NULL,
  linked_at   TEXT NOT NULL
);

-- What the API returned, normalized and small. A row after its expires_at is a miss, and the bot deletes it.
-- scope is "fights", "actors" or "table:<fight>:<section>". A live report or an unfinished fight gets a short life.
CREATE TABLE wcl_report_cache (
  report_code TEXT NOT NULL,
  scope       TEXT NOT NULL,
  body        TEXT NOT NULL CHECK (json_valid(body)),
  fetched_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  PRIMARY KEY (report_code, scope)
);
CREATE INDEX idx_wcl_report_cache_expires ON wcl_report_cache(expires_at);

-- One row. The last quota numbers that the API gave, and the time when the hour of points ends.
CREATE TABLE wcl_budget (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  limit_per_hour INTEGER NOT NULL CHECK (limit_per_hour > 0),
  spent          INTEGER NOT NULL CHECK (spent >= 0),
  resets_at      TEXT NOT NULL
);
