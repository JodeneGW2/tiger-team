-- The last upload of a settled raid that a late-report run has read. A raid
-- whose last_upload_at is later than this (or than settled_at, when no run has
-- read one yet) has an upload that no run has checked for a wrong delivery
-- (rules 8, 28 and 29). The maintenance run starts a run for it, so a lost
-- kick job or two uploads in one minute lose nothing.
ALTER TABLE addon_raid_settlements ADD COLUMN late_read_at TEXT;
