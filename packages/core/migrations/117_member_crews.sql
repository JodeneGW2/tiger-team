-- The guild has two crews, Onyx and Amber. A member is in one crew or in none.
-- Officers set the crew, and this column is the record: the bot copies it to
-- the Discord roles Onyx and Amber, and a role change made by hand in Discord
-- does not change it. NULL means no crew yet.
ALTER TABLE members ADD COLUMN crew TEXT CHECK (crew IN ('onyx', 'amber'));
ALTER TABLE members ADD COLUMN crew_set_at TEXT;
