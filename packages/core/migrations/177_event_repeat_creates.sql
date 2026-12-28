-- Durable discovery and reconciliation records for finite repeating guild events.
-- Maintenance peeks saved occurrences, marks incomplete batches for user-triggered retry,
-- and expires them at first_starts_at without creating or publishing events.
-- No raw idempotency key or secret is stored. Terminal states clear input_json and reconcile_due_at.
-- Admitted writers hold a timed exclusive lease (lease_owner, lease_until) across occurrence writes so
-- dismissal and concurrent writers stay mutually exclusive and crash recovery works once lease_until passes.
-- No backfill runs: existing events and event_series rows stay unchanged.
-- No foreign key on creator_id because a guild owner can manage events without a members row.
-- Rollback to a pre-177 Worker keeps this table intact without dropping data.
CREATE TABLE event_repeat_creates (
  id TEXT PRIMARY KEY CHECK (length(id) = 16 AND id NOT GLOB '*[^0-9a-f]*'),
  creator_id TEXT NOT NULL CHECK (length(trim(creator_id)) > 0),
  channel_id TEXT NOT NULL CHECK (length(channel_id) BETWEEN 17 AND 20 AND channel_id NOT GLOB '*[^0-9]*'),
  key_digest TEXT NOT NULL CHECK (length(key_digest) = 64 AND key_digest NOT GLOB '*[^0-9a-f]*'),
  input_digest TEXT NOT NULL CHECK (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  input_json TEXT CHECK (input_json IS NULL OR json_valid(input_json)),
  occurrence_ids_json TEXT NOT NULL CHECK (
    json_valid(occurrence_ids_json)
    AND json_type(occurrence_ids_json) = 'array'
    AND json_array_length(occurrence_ids_json) BETWEEN 2 AND 52
  ),
  occurrence_states TEXT NOT NULL CHECK (
    length(occurrence_states) BETWEEN 2 AND 52
    AND occurrence_states NOT GLOB '*[^usmdc]*'
  ),
  total_count INTEGER NOT NULL CHECK (
    typeof(total_count) = 'integer'
    AND total_count BETWEEN 2 AND 52
    AND length(occurrence_states) = total_count
    AND json_array_length(occurrence_ids_json) = total_count
  ),
  saved_count INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(saved_count) = 'integer'
    AND saved_count BETWEEN 0 AND total_count
  ),
  missing_count INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(missing_count) = 'integer'
    AND missing_count BETWEEN 0 AND total_count
    AND saved_count + missing_count <= total_count
  ),
  scan_index INTEGER NOT NULL DEFAULT 0 CHECK (
    typeof(scan_index) = 'integer'
    AND scan_index BETWEEN 0 AND total_count
  ),
  first_starts_at TEXT NOT NULL CHECK (length(trim(first_starts_at)) > 0),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'retry_required', 'completed', 'expired', 'deleted', 'conflict', 'dismissed')
  ),
  reconcile_due_at INTEGER CHECK (reconcile_due_at IS NULL OR typeof(reconcile_due_at) = 'integer'),
  owner_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (owner_confirmed IN (0, 1)),
  lease_owner TEXT CHECK (
    lease_owner IS NULL
    OR (length(trim(lease_owner)) = length(lease_owner) AND length(lease_owner) BETWEEN 1 AND 64)
  ),
  lease_until INTEGER CHECK (lease_until IS NULL OR typeof(lease_until) = 'integer'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL)),
  CHECK (
    status NOT IN ('completed', 'dismissed')
    OR (lease_owner IS NULL AND lease_until IS NULL)
  ),
  CHECK (
    (status IN ('pending', 'retry_required') AND input_json IS NOT NULL AND reconcile_due_at IS NOT NULL)
    OR (status NOT IN ('pending', 'retry_required') AND input_json IS NULL AND reconcile_due_at IS NULL)
  )
);

CREATE INDEX idx_event_repeat_creates_due
  ON event_repeat_creates (reconcile_due_at, id)
  WHERE reconcile_due_at IS NOT NULL;

CREATE INDEX idx_event_repeat_creates_status_start
  ON event_repeat_creates (status, first_starts_at, id);

CREATE INDEX idx_event_repeat_creates_terminal_updated
  ON event_repeat_creates (updated_at, id)
  WHERE reconcile_due_at IS NULL;
