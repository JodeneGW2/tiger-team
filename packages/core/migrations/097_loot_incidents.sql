-- The loot incident ledger (loot policy rules 8 and 23). An incident records a
-- loot fact that the books did not get right: a wrong delivery, a correction
-- after a confirmed delivery, an item that could not be delivered, or an award
-- that the settlement did not book. An incident never changes the books.
--
-- The ledger is append-only. The facts of a row never change after the insert,
-- and no row is deleted. The one permitted update writes the resolution
-- (resolution, resolved_by, resolved_at) once, on a row that has none.
--
-- slot_key is the loot slot of an addon item. drop_id is the award that the
-- incident refers to, when one was booked. from_member_id is the member who
-- should have the item (or who had it), to_member_id is the member who got it.
-- recorded_by is the officer who recorded it, or NULL when the settlement
-- recorded it (source 'settlement'). source_key makes an automatic insert
-- happen once: the settlement uses the slot key of the item.
CREATE TABLE loot_incidents (
  id              INTEGER PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('wrong_delivery', 'correction', 'undelivered', 'conflict', 'other')),
  raid_id         INTEGER REFERENCES raids(id),
  item_name       TEXT NOT NULL CHECK (length(item_name) BETWEEN 1 AND 100),
  slot_key        TEXT,
  drop_id         INTEGER REFERENCES qm_drops(id),
  from_member_id  TEXT REFERENCES members(id),
  to_member_id    TEXT REFERENCES members(id),
  summary         TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 500),
  source          TEXT NOT NULL CHECK (source IN ('officer', 'settlement')),
  source_key      TEXT UNIQUE,
  recorded_by     TEXT REFERENCES members(id),
  recorded_at     TEXT NOT NULL,
  resolution      TEXT CHECK (resolution IS NULL OR length(resolution) BETWEEN 1 AND 500),
  resolved_by     TEXT REFERENCES members(id),
  resolved_at     TEXT,
  CHECK ((source = 'officer') = (recorded_by IS NOT NULL)),
  CHECK ((resolution IS NULL) = (resolved_at IS NULL) AND (resolved_by IS NULL OR resolved_at IS NOT NULL))
);
CREATE INDEX idx_loot_incidents_raid ON loot_incidents(raid_id, id);
CREATE INDEX idx_loot_incidents_from ON loot_incidents(from_member_id, id);
CREATE INDEX idx_loot_incidents_to ON loot_incidents(to_member_id, id);

CREATE TRIGGER loot_incidents_no_delete BEFORE DELETE ON loot_incidents BEGIN
  SELECT RAISE(ABORT, 'loot_incidents is append-only');
END;

CREATE TRIGGER loot_incidents_facts_fixed BEFORE UPDATE ON loot_incidents
WHEN OLD.resolved_at IS NOT NULL
  OR NEW.resolved_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.raid_id IS NOT OLD.raid_id
  OR NEW.item_name IS NOT OLD.item_name OR NEW.slot_key IS NOT OLD.slot_key OR NEW.drop_id IS NOT OLD.drop_id
  OR NEW.from_member_id IS NOT OLD.from_member_id OR NEW.to_member_id IS NOT OLD.to_member_id
  OR NEW.summary IS NOT OLD.summary OR NEW.source IS NOT OLD.source OR NEW.source_key IS NOT OLD.source_key
  OR NEW.recorded_by IS NOT OLD.recorded_by OR NEW.recorded_at IS NOT OLD.recorded_at
BEGIN
  SELECT RAISE(ABORT, 'loot_incidents keeps its facts; only one resolution can be added');
END;
