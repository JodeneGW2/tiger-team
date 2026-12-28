ALTER TABLE event_index ADD COLUMN ends_at TEXT;
ALTER TABLE event_index ADD COLUMN publish_at TEXT;
ALTER TABLE event_index ADD COLUMN indexed_version INTEGER;
CREATE INDEX event_index_page ON event_index (status, starts_at, id);
