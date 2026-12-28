-- The device that a browser link request made. The confirm page shows "linked"
-- only while this device works: a request that an unlink used up made no device.
ALTER TABLE addon_link_requests ADD COLUMN device_id TEXT REFERENCES addon_devices(id);
