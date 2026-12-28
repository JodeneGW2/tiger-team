-- Two crews of one team can raid at the same time. An addon attendance row keeps the wall-clock
-- spans that it covers (JSON, Unix seconds, merged), so the qualification count can count a minute
-- that falls in two overlapping raids once. A row with no spans (a manual record, or older) starts at the raid start.
ALTER TABLE attendance ADD COLUMN spans TEXT;

-- Once another booking moves the ledgers after a raid's package was made, the package keeps its old turns for the whole raid.
-- The settlement stores that, so a later run of the same raid still checks its awards against the live ledgers and not against the package.
ALTER TABLE addon_raid_settlements ADD COLUMN ledgers_moved INTEGER NOT NULL DEFAULT 0;
