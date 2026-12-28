-- A count of the uploads of a raid, and the count that the late-report run has read.
-- Two uploads can have the same receipt time, so a time cannot tell which upload
-- is unread (rules 8, 28 and 29). A raid with a higher upload_generation than
-- late_read_generation has an upload that no run has checked for a wrong delivery.
ALTER TABLE addon_raid_settlements ADD COLUMN upload_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE addon_raid_settlements ADD COLUMN late_read_generation INTEGER NOT NULL DEFAULT 0;

-- Each raid that exists has had one upload at least. It counts as read when a run read it, or when it settled after its last upload.
UPDATE addon_raid_settlements SET upload_generation = 1,
  late_read_generation = CASE WHEN COALESCE(late_read_at, settled_at, '') >= last_upload_at THEN 1 ELSE 0 END;
