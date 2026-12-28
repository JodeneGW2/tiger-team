-- A boss strategy draft can be written for the confirmed roster of one raid. The link stays outside the strategy
-- content, so the addon and the installer never see it. A draft with no raid has all three columns empty.
-- Confirm refuses a bound draft when a newer roster proposal of that raid was confirmed after the draft.
-- An old Worker never writes these columns, so its drafts stay unbound.
ALTER TABLE boss_strategies ADD COLUMN raid_id INTEGER REFERENCES raids(id);
ALTER TABLE boss_strategies ADD COLUMN roster_proposal_id TEXT REFERENCES raid_roster_proposals(id);
ALTER TABLE boss_strategies ADD COLUMN roster_ref TEXT;
