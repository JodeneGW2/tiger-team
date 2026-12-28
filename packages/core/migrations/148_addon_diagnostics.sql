-- Addon diagnostics. The uploader sends a short code for a Quartermaster error (POST /api/addon/diagnostics).
-- A row holds only the addon version, a code from a fixed list and where the error happened: an event or an action,
-- and optionally a shipped file and line. It has no member, device, install, character, chat text or error text.
-- A repeat of the same report moves last_seen only. It never changes state, so a resolved report stays resolved.
-- The Worker marks a batch sent after T3 accepts it. No public route reads these rows.
CREATE TABLE addon_diagnostics (
  version    TEXT NOT NULL,
  code       TEXT NOT NULL,
  context    TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending',
  UNIQUE (version, code, context)
);
CREATE INDEX addon_diagnostics_pending ON addon_diagnostics (first_seen) WHERE state = 'pending';
