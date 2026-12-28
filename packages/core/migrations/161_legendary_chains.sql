-- Stores append-only post-opening enrollments per season. Opening positions come directly from qm_seasons.opening_order.prized.
CREATE TABLE qm_legendary_positions (
  season_id INTEGER NOT NULL REFERENCES qm_seasons(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  seq INTEGER NOT NULL CHECK (seq > 0),
  basis TEXT NOT NULL CHECK (basis IN ('enrolled', 'raid_rank')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (season_id, member_id),
  UNIQUE (season_id, seq)
);

CREATE TRIGGER legendary_position_insert_no_opening BEFORE INSERT ON qm_legendary_positions
WHEN EXISTS (
  SELECT 1 FROM qm_seasons s,
    json_each(
      CASE WHEN json_valid(s.opening_order) AND json_type(s.opening_order, '$.prized') = 'array'
        THEN s.opening_order END,
      '$.prized'
    ) j
  WHERE s.id = NEW.season_id AND j.value = NEW.member_id
)
BEGIN SELECT RAISE(ABORT, 'Opening order members cannot be inserted as late Legendary positions'); END;
CREATE TRIGGER legendary_position_update BEFORE UPDATE ON qm_legendary_positions
BEGIN SELECT RAISE(ABORT, 'Legendary positions are permanent'); END;
CREATE TRIGGER legendary_position_delete BEFORE DELETE ON qm_legendary_positions
BEGIN SELECT RAISE(ABORT, 'Legendary positions are permanent'); END;
CREATE TRIGGER legendary_opening_order_locked BEFORE UPDATE OF opening_order ON qm_seasons
WHEN OLD.opening_order IS NOT NULL AND NEW.opening_order IS NOT OLD.opening_order
  AND (
    OLD.status = 'closed'
    OR EXISTS (SELECT 1 FROM qm_drops WHERE season_id = OLD.id AND state IN ('closed', 'delivered'))
    OR EXISTS (SELECT 1 FROM addon_awards a JOIN raids r ON r.id = a.raid_id WHERE r.season_id = OLD.id AND a.state IN ('delivered', 'undelivered'))
    OR EXISTS (SELECT 1 FROM qm_chain_copies c JOIN raids r ON r.id = c.raid_id WHERE r.season_id = OLD.id AND c.decision IS NOT NULL AND json_extract(c.decision, '$.winner') IS NOT NULL)
    OR EXISTS (SELECT 1 FROM qm_accounts WHERE season_id = OLD.id AND credit_num <> '0')
  )
BEGIN SELECT RAISE(ABORT, 'Opening order cannot change after season awards'); END;

CREATE TABLE qm_chains (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  precursor_id INTEGER NOT NULL UNIQUE CHECK (precursor_id > 0)
);

INSERT INTO qm_chains (slug, name, precursor_id)
VALUES ('taldramir', 'Taldramir, the Whispering Wood', 266151);

CREATE TABLE qm_chain_versions (
  chain_id INTEGER NOT NULL REFERENCES qm_chains(id),
  version INTEGER NOT NULL CHECK (version > 0),
  active INTEGER NOT NULL CHECK (active IN (0,1)),
  classes TEXT NOT NULL CHECK (json_valid(classes)),
  roles TEXT NOT NULL CHECK (json_valid(roles)),
  components TEXT NOT NULL CHECK (json_valid(components)),
  by TEXT NOT NULL REFERENCES members(id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at TEXT NOT NULL,
  effective_at TEXT NOT NULL CHECK (unixepoch(effective_at) - unixepoch(at) = 259200),
  request_key TEXT UNIQUE,
  announcement TEXT CHECK (request_key IS NULL OR announcement IS NOT NULL),
  PRIMARY KEY (chain_id, version)
);

CREATE TABLE qm_chain_activation (
  chain_id INTEGER PRIMARY KEY REFERENCES qm_chains(id),
  by TEXT NOT NULL REFERENCES members(id),
  at TEXT NOT NULL,
  game_evidence TEXT NOT NULL CHECK (length(trim(game_evidence)) > 0)
);

CREATE TABLE qm_chain_events (
  id INTEGER PRIMARY KEY,
  chain_id INTEGER NOT NULL REFERENCES qm_chains(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'invite', 'opt_in', 'leave', 'holder', 'holder_void', 'confirm_void',
    'member_receipt', 'member_non_receipt', 'non_receipt', 'transfer_giver',
    'transfer_recipient', 'transfer_impossible', 'corrective_transfer', 'transfer_applied', 'writer_lost'
  )),
  source TEXT NOT NULL CHECK (source IN ('member', 'delivery', 'check', 'officer')),
  evidence TEXT,
  voids_id INTEGER REFERENCES qm_chain_events(id),
  raid_id INTEGER REFERENCES raids(id),
  copy_key TEXT,
  reason TEXT,
  by TEXT NOT NULL REFERENCES members(id),
  at TEXT NOT NULL,
  fact_key TEXT UNIQUE
);
CREATE INDEX qm_chain_events_member ON qm_chain_events (chain_id, member_id, at);
CREATE INDEX qm_chain_events_raid ON qm_chain_events (raid_id, copy_key, at);

CREATE TRIGGER chain_fact_update BEFORE UPDATE ON qm_chain_events
BEGIN SELECT RAISE(ABORT, 'Legendary facts are append-only'); END;
CREATE TRIGGER chain_fact_delete BEFORE DELETE ON qm_chain_events
BEGIN SELECT RAISE(ABORT, 'Legendary facts are append-only'); END;
CREATE TRIGGER chain_version_update BEFORE UPDATE ON qm_chain_versions
BEGIN SELECT RAISE(ABORT, 'Legendary versions are append-only'); END;
CREATE TRIGGER chain_version_delete BEFORE DELETE ON qm_chain_versions
BEGIN SELECT RAISE(ABORT, 'Legendary versions are append-only'); END;

CREATE TABLE qm_chain_installs (
  install_id TEXT PRIMARY KEY REFERENCES addon_installs(install_id),
  addon_version TEXT NOT NULL
);

CREATE TABLE qm_chain_packages (
  raid_id INTEGER NOT NULL REFERENCES raid_loot_snapshots(raid_id),
  install_id TEXT NOT NULL REFERENCES addon_installs(install_id),
  package_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  data_schema INTEGER NOT NULL CHECK (data_schema = 3),
  addon_version TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY (raid_id, install_id, package_id)
);

ALTER TABLE addon_events ADD COLUMN rseq INTEGER CHECK (rseq IS NULL OR rseq > 0);
ALTER TABLE addon_events ADD COLUMN imported_by TEXT REFERENCES members(id);
ALTER TABLE addon_events ADD COLUMN receive_batch TEXT;
ALTER TABLE addon_events ADD COLUMN qm_actor_id TEXT;
ALTER TABLE addon_events ADD COLUMN qm_actor_rank TEXT;
ALTER TABLE addon_events ADD COLUMN qm_device_valid INTEGER CHECK (qm_device_valid IN (0, 1));
ALTER TABLE addon_events ADD COLUMN qm_members_by_name TEXT CHECK (json_valid(qm_members_by_name));

UPDATE addon_events SET qm_actor_id = (SELECT member_id FROM addon_devices WHERE id = addon_events.device_id);

CREATE TRIGGER qm_addon_event_identity_immutable
BEFORE UPDATE OF qm_actor_id, qm_actor_rank, qm_device_valid, qm_members_by_name ON addon_events
BEGIN SELECT RAISE(ABORT, 'addon_event_identity_immutable'); END;
CREATE INDEX addon_events_raid_rseq ON addon_events (raid_id, install_id, rseq) WHERE rseq IS NOT NULL;

CREATE TABLE qm_chain_event_conflicts (
  raid_id INTEGER NOT NULL REFERENCES raids(id),
  install_id TEXT NOT NULL REFERENCES addon_installs(install_id),
  seq INTEGER NOT NULL,
  rseq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  imported_by TEXT REFERENCES members(id),
  PRIMARY KEY (raid_id, install_id, seq, rseq, at, kind, payload)
);

CREATE TABLE qm_chain_copies (
  copy_key TEXT PRIMARY KEY,
  raid_id INTEGER NOT NULL REFERENCES raids(id),
  chain_id INTEGER NOT NULL REFERENCES qm_chains(id),
  first_slot_key TEXT NOT NULL,
  decision TEXT CHECK (decision IS NULL OR json_valid(decision)),
  recorded_at TEXT NOT NULL
);
CREATE INDEX qm_chain_copies_raid ON qm_chain_copies (raid_id, chain_id);

CREATE TABLE qm_chain_incidents (
  incident_key TEXT PRIMARY KEY,
  raid_id INTEGER REFERENCES raids(id),
  copy_key TEXT,
  kind TEXT NOT NULL,
  evidence TEXT NOT NULL
);

CREATE TABLE qm_chain_fact_states (
  id INTEGER PRIMARY KEY,
  fact_id INTEGER NOT NULL REFERENCES qm_chain_events(id),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  at TEXT NOT NULL
);
CREATE INDEX qm_chain_fact_states_at ON qm_chain_fact_states (fact_id, at, id);

CREATE VIEW qm_chain_current_events AS
SELECT e.* FROM qm_chain_events e
WHERE COALESCE((SELECT active FROM qm_chain_fact_states s WHERE s.fact_id = e.id ORDER BY s.id DESC LIMIT 1), 1) = 1;

CREATE VIEW qm_chain_active_holders AS
SELECT h.* FROM qm_chain_current_events h WHERE h.kind = 'holder'
  AND NOT EXISTS (SELECT 1 FROM qm_chain_current_events v WHERE v.kind = 'holder_void' AND v.voids_id = h.id);

CREATE TABLE qm_chain_reports (
  raid_id INTEGER PRIMARY KEY REFERENCES raid_loot_snapshots(raid_id),
  state TEXT NOT NULL CHECK (state IN ('incomplete', 'reported_with_gap', 'reconciled')),
  history TEXT NOT NULL CHECK (json_valid(history)),
  gaps TEXT NOT NULL CHECK (json_valid(gaps)),
  updated_at TEXT NOT NULL,
  unreported_at TEXT
);

CREATE TABLE qm_chain_member_history (
  id INTEGER PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  rank TEXT NOT NULL,
  left_at TEXT,
  joined_at TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX qm_chain_member_history_at ON qm_chain_member_history (member_id, at, id);

INSERT INTO qm_chain_member_history (member_id, rank, left_at, joined_at, at)
SELECT id, rank, left_at, joined_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM members;

CREATE TRIGGER qm_chain_member_added AFTER INSERT ON members
BEGIN
  INSERT INTO qm_chain_member_history (member_id, rank, left_at, joined_at, at)
  VALUES (NEW.id, NEW.rank, NEW.left_at, NEW.joined_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;
CREATE TRIGGER qm_chain_member_changed AFTER UPDATE OF rank, left_at, joined_at ON members
WHEN NEW.rank IS NOT OLD.rank OR NEW.left_at IS NOT OLD.left_at OR NEW.joined_at IS NOT OLD.joined_at
BEGIN
  INSERT INTO qm_chain_member_history (member_id, rank, left_at, joined_at, at)
  VALUES (NEW.id, NEW.rank, NEW.left_at, NEW.joined_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TABLE qm_chain_character_history (
  id INTEGER PRIMARY KEY,
  character_id INTEGER NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  main TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  spec TEXT NOT NULL,
  class TEXT NOT NULL,
  role TEXT NOT NULL,
  is_main INTEGER NOT NULL,
  archived_at TEXT,
  kind TEXT CHECK (kind IN ('main', 'role')),
  by TEXT REFERENCES members(id),
  at TEXT NOT NULL
);
CREATE INDEX qm_chain_character_history_at ON qm_chain_character_history (character_id, at, id);

ALTER TABLE characters ADD COLUMN qm_changed_by TEXT REFERENCES members(id);
ALTER TABLE characters ADD COLUMN qm_changed_at TEXT;
ALTER TABLE characters ADD COLUMN qm_change_seq INTEGER NOT NULL DEFAULT 0;

INSERT INTO qm_chain_character_history (character_id, member_id, main, first_name, last_name, spec, class, role, is_main, archived_at, at)
SELECT id, member_id, first_name || ' ' || last_name, first_name, last_name, spec, class, role, is_main, archived_at,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM characters;

CREATE TRIGGER qm_chain_character_added AFTER INSERT ON characters
BEGIN
  INSERT INTO qm_chain_character_history (character_id, member_id, main, first_name, last_name, spec, class, role, is_main, archived_at, kind, by, at)
  VALUES (NEW.id, NEW.member_id, NEW.first_name || ' ' || NEW.last_name, NEW.first_name, NEW.last_name, NEW.spec, NEW.class, NEW.role, NEW.is_main, NEW.archived_at,
    CASE WHEN NEW.is_main = 1 THEN 'main' END, NEW.qm_changed_by,
    COALESCE(NEW.qm_changed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
END;
CREATE TRIGGER qm_chain_character_changed AFTER UPDATE OF first_name, last_name, class, spec, role, is_main, archived_at, member_id ON characters
WHEN NEW.first_name IS NOT OLD.first_name OR NEW.last_name IS NOT OLD.last_name OR NEW.class IS NOT OLD.class
  OR NEW.spec IS NOT OLD.spec OR NEW.role IS NOT OLD.role OR NEW.is_main IS NOT OLD.is_main OR NEW.archived_at IS NOT OLD.archived_at OR NEW.member_id IS NOT OLD.member_id
BEGIN
  INSERT INTO qm_chain_character_history (character_id, member_id, main, first_name, last_name, spec, class, role, is_main, archived_at, kind, by, at)
  VALUES (NEW.id, NEW.member_id, NEW.first_name || ' ' || NEW.last_name, NEW.first_name, NEW.last_name, NEW.spec, NEW.class, NEW.role, NEW.is_main, NEW.archived_at,
    CASE WHEN NEW.is_main = 1 AND OLD.is_main <> 1 THEN 'main' WHEN NEW.role <> OLD.role THEN 'role' END,
    CASE WHEN NEW.qm_change_seq <> OLD.qm_change_seq THEN NEW.qm_changed_by END,
    CASE WHEN NEW.qm_change_seq <> OLD.qm_change_seq THEN NEW.qm_changed_at ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END);
END;
CREATE TRIGGER qm_chain_character_removed AFTER DELETE ON characters
BEGIN
  INSERT INTO qm_chain_character_history (character_id, member_id, main, first_name, last_name, spec, class, role, is_main, archived_at, at)
  VALUES (OLD.id, OLD.member_id, OLD.first_name || ' ' || OLD.last_name, OLD.first_name, OLD.last_name, OLD.spec, OLD.class, OLD.role, 0,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TABLE qm_chain_copy_states (
  id INTEGER PRIMARY KEY,
  copy_key TEXT NOT NULL REFERENCES qm_chain_copies(copy_key),
  state TEXT NOT NULL CHECK (json_valid(state)),
  at TEXT NOT NULL
);
CREATE INDEX qm_chain_copy_states_at ON qm_chain_copy_states (copy_key, at, id);

CREATE TABLE qm_chain_report_states (
  id INTEGER PRIMARY KEY,
  raid_id INTEGER NOT NULL REFERENCES qm_chain_reports(raid_id),
  state TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX qm_chain_report_states_at ON qm_chain_report_states (raid_id, at, id);

CREATE TABLE qm_chain_raid_revision (
  raid_id INTEGER PRIMARY KEY REFERENCES raids(id),
  revision INTEGER NOT NULL
);
CREATE TABLE qm_chain_write_guard (
  ready INTEGER NOT NULL CONSTRAINT chain_raid_changed CHECK (ready = 1)
);

ALTER TABLE qm_chain_incidents ADD COLUMN notified_at TEXT;
ALTER TABLE qm_chain_incidents ADD COLUMN superseded_at TEXT;
ALTER TABLE qm_chain_incidents ADD COLUMN resolved_at TEXT;
ALTER TABLE qm_chain_incidents ADD COLUMN pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1));
ALTER TABLE qm_chain_incidents ADD COLUMN projected INTEGER NOT NULL DEFAULT 0 CHECK (projected IN (0, 1));

CREATE TABLE qm_chain_member_notices (
  notice_key TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('pass', 'possession', 'unresolved')),
  at INTEGER NOT NULL,
  notified_at TEXT,
  superseded_at TEXT
);
