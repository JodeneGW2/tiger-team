-- Only a completed name check can release notices for the current scan.
ALTER TABLE guild_roster_scan ADD COLUMN reconciled_event_id TEXT;
