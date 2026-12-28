-- The planned raid group (1 to 8) of one sign-up. NULL: no saved group, the addon plans the group from the roles.
-- The addon reads it from the calendar data (confirmed_rows) and shows it in Raid Tools, Groups, Planned.
ALTER TABLE signups ADD COLUMN raid_group INTEGER CHECK (raid_group IS NULL OR (typeof(raid_group) = 'integer' AND raid_group BETWEEN 1 AND 8));
