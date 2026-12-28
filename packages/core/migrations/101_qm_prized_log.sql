-- The prized list before each change (loot rules 31 and 33). The raid loot
-- snapshot freezes 30 minutes before the start, but the first snapshot can be
-- made later. It then reads the list as it was at the cutoff: the state before
-- the first change after the cutoff. One row per revision bump: the revision
-- and the entries as they were before the change.
CREATE TABLE qm_prized_log (
  revision_before  INTEGER PRIMARY KEY CHECK (revision_before >= 0),
  changed_at       TEXT NOT NULL,
  ids              TEXT NOT NULL,
  names            TEXT NOT NULL
);
