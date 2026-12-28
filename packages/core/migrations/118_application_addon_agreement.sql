-- The guild addon is mandatory for members. An applicant agrees to use it on
-- the review step, next to the loot policy agreement. NULL means no agreement
-- is recorded, which is the case for applications sent before this column.
ALTER TABLE application_drafts ADD COLUMN addon_agreed_at TEXT;
ALTER TABLE applications ADD COLUMN addon_agreed_at TEXT;
