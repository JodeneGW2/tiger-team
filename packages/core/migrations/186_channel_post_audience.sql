ALTER TABLE channel_posts ADD COLUMN target_audience TEXT CHECK (target_audience IN ('public', 'members', 'officers'));
