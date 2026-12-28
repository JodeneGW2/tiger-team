-- Addon diagnostics, schema 2. A report with a `detail` object does not become a row of addon_diagnostics. It can become one
-- sample here, and a sample is one Sentry event. An issue is a version, a category and an operation: a named site, or the context
-- of the report when the site is "other". The counts of the addon (hits, sessions) are totals since the addon kept them. They are
-- never added up and never make a sample alone: a new reproduction shape makes one (sample_key shape:<hash>), and so does a
-- milestone of 1, 5, 25 or 100 hits that no earlier sample of the issue had (sample_key hits:<n>). Every sample records the
-- highest milestone that its hits reached, so a repeat of the same report adds nothing.
-- An issue keeps at most 6 shape samples and 4 milestone samples, and the table keeps at most 2000 rows. The detail is the
-- validated JSON of the detail object: fixed words and numbers, no member, device, install, chat text or error text.
-- Samples go to Sentry in order of id. A sent sample stays as the record of what the issue already had, until the 30 day prune.
CREATE TABLE addon_diagnostic_samples (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  version          TEXT NOT NULL,
  category         TEXT NOT NULL,
  operation        TEXT NOT NULL,
  sample_key       TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (reason IN ('shape', 'milestone')),
  milestone        INTEGER NOT NULL CHECK (milestone IN (1, 5, 25, 100)),
  context          TEXT NOT NULL,
  detail           TEXT NOT NULL,
  uploader_kind    TEXT CHECK (uploader_kind IN ('member', 'officer')),
  uploader_version TEXT,
  created_at       TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'obsolete')),
  UNIQUE (version, category, operation, sample_key)
);
CREATE INDEX addon_diagnostic_samples_pending ON addon_diagnostic_samples (id) WHERE state = 'pending';
CREATE INDEX addon_diagnostic_samples_created ON addon_diagnostic_samples (created_at);
