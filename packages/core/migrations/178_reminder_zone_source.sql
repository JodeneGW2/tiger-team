-- Older reminders have no record of how the member chose the time zone.
-- Keep NULL for these rows and for writes from an older Worker.
ALTER TABLE member_reminders ADD COLUMN zone_source TEXT
  CHECK (zone_source IN ('given', 'saved', 'default'));
