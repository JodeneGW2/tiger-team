-- When the bot first told this member that it remembers what they say. NULL until the first answer that used memory.
ALTER TABLE members ADD COLUMN memory_notice_at TEXT;
