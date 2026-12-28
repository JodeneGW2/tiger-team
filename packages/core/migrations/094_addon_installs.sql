-- Each addon install (the install_id of one SavedVariables file) belongs to the
-- device that uploaded events for it first (addon/SYNC.md, "Who may sync"). A
-- second device that sends the same install_id stores nothing, so it cannot add
-- events to the install of the raid's writer. Existing installs keep the device
-- of their first stored event.
CREATE TABLE addon_installs (
  install_id  TEXT PRIMARY KEY,
  device_id   TEXT NOT NULL REFERENCES addon_devices(id),
  created_at  TEXT NOT NULL
);
CREATE INDEX idx_addon_installs_device ON addon_installs(device_id);

INSERT INTO addon_installs (install_id, device_id, created_at)
  SELECT e.install_id, e.device_id, e.received_at FROM addon_events e
  WHERE e.event_id = (SELECT f.event_id FROM addon_events f WHERE f.install_id = e.install_id ORDER BY f.received_at, f.seq LIMIT 1);
