-- The records of a raid's start that its loot replay reads (policy section 2:
-- qualification stays fixed throughout a raid, and the approved main spec and
-- raid role lock before it starts; section 15: keep the catalogue version and
-- the qualification at the start). The maintenance run, the first addon state
-- after the start, or the settlement writes the row once. payload is JSON: the
-- raid-rank members and their active characters with class, spec and role, the
-- enrollees, the credited raids before the start, and the prized list with its
-- version.
CREATE TABLE raid_loot_snapshots (
  raid_id   INTEGER PRIMARY KEY REFERENCES raids(id),
  taken_at  TEXT NOT NULL,
  payload   TEXT NOT NULL
);
