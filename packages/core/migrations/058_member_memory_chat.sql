-- Chat facts record the channel of their source message. A member can switch memory off.
ALTER TABLE member_memory ADD COLUMN source_channel_id TEXT;
ALTER TABLE members ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0 CHECK (memory_off IN (0, 1));
