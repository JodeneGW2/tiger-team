-- SQLite cannot change a CHECK constraint or query another table inside CHECK.
-- Rebuild qm_chain_versions with its stored rows and check the Taldramir slug in an AFTER INSERT trigger.
-- AFTER INSERT runs after primary-key conflict handling so ON CONFLICT DO NOTHING still ignores duplicate v1 writes.
CREATE TABLE qm_chain_versions_new (
  chain_id INTEGER NOT NULL REFERENCES qm_chains(id),
  version INTEGER NOT NULL CHECK (version > 0),
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  classes TEXT NOT NULL CHECK (json_valid(classes)),
  roles TEXT NOT NULL CHECK (json_valid(roles)),
  components TEXT NOT NULL CHECK (json_valid(components)),
  by TEXT NOT NULL REFERENCES members(id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at TEXT NOT NULL,
  effective_at TEXT NOT NULL CHECK (
    unixepoch(effective_at) - unixepoch(at) = 259200
    OR (version = 1 AND active = 1 AND effective_at = at)
  ),
  request_key TEXT UNIQUE,
  announcement TEXT CHECK (request_key IS NULL OR announcement IS NOT NULL),
  PRIMARY KEY (chain_id, version)
);

INSERT INTO qm_chain_versions_new (
  chain_id, version, active, classes, roles, components, by, reason, at, effective_at, request_key, announcement
)
SELECT
  chain_id, version, active, classes, roles, components, by, reason, at, effective_at, request_key, announcement
FROM qm_chain_versions;

DROP TABLE qm_chain_versions;

ALTER TABLE qm_chain_versions_new RENAME TO qm_chain_versions;

-- Migration 161 accepted unreadable timestamps. Preserve those rows during the copy.
-- Reject unreadable timestamps on all new writes, including immediate publication.
CREATE TRIGGER chain_version_insert_effective AFTER INSERT ON qm_chain_versions
WHEN unixepoch(NEW.effective_at) - unixepoch(NEW.at) IS NOT 259200
  AND NOT (
    unixepoch(NEW.at) IS NOT NULL
    AND NEW.version = 1
    AND NEW.active = 1
    AND NEW.effective_at = NEW.at
    AND EXISTS (SELECT 1 FROM qm_chains WHERE id = NEW.chain_id AND slug = 'taldramir')
    AND NOT EXISTS (SELECT 1 FROM qm_chain_versions WHERE chain_id = NEW.chain_id AND version <> NEW.version)
  )
BEGIN SELECT RAISE(ABORT, 'Only the first active Taldramir version can take effect at publication'); END;

CREATE TRIGGER chain_version_update BEFORE UPDATE ON qm_chain_versions
BEGIN SELECT RAISE(ABORT, 'Legendary versions are append-only'); END;
CREATE TRIGGER chain_version_delete BEFORE DELETE ON qm_chain_versions
BEGIN SELECT RAISE(ABORT, 'Legendary versions are append-only'); END;
