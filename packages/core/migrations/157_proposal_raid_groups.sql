-- The planned raid group (1 to 8) of one seat in a roster proposal. NULL: the seat has no group, which is every seat of a list without groups and every reserve.
-- Confirm copies the group of a main seat to its signup, where the addon reads it. A draft never changes a signup.
-- An old Worker never writes the column, so its drafts stay ungrouped.
ALTER TABLE raid_roster_proposal_members ADD COLUMN raid_group INTEGER CHECK (raid_group IS NULL OR (typeof(raid_group) = 'integer' AND raid_group BETWEEN 1 AND 8));
