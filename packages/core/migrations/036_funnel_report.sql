-- The application funnel report. `started_at` is the draft's creation time,
-- copied at submit, so the report can measure start to submit. The records
-- table keeps one privacy-safe row per application (ids, times, outcome,
-- overall band; never answers or names), so the totals since launch survive
-- the purge of decided applications.
ALTER TABLE applications ADD COLUMN started_at TEXT;

CREATE TABLE funnel_records (
  application_id INTEGER PRIMARY KEY,
  started_at     TEXT,
  submitted_at   TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('open', 'accepted', 'declined', 'withdrawn')),
  decided_at     TEXT,
  overall        INTEGER CHECK (overall IS NULL OR overall IN (1, 2, 3)),
  recorded_at    TEXT NOT NULL
);
