-- Two crews can raid at the same time. An addon event now names the raid and the
-- package that it came from. package_id is the package of that event. ambiguous is 1
-- for an event that has no raid_id and fits more than one raid: it has no raid until
-- an officer checks it. raid_id stays the raid that the bot placed the event in.
ALTER TABLE addon_events ADD COLUMN package_id TEXT;
ALTER TABLE addon_events ADD COLUMN ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (ambiguous IN (0, 1));
CREATE INDEX idx_addon_events_ambiguous ON addon_events(ambiguous, received_at) WHERE ambiguous = 1;
