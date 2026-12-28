-- Stage A shadow of the free-text Action route (design brief
-- 2026-10-09-clef-routes-wiring). One row per officer mention. The shadow job
-- writes what the new pipeline would have done; today's path writes what it
-- actually did when it settles. Each writer updates only its own columns, so
-- the order of the two does not matter. Nothing here is a label of correctness.
CREATE TABLE shadow_runs (
  message_id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The request's words, kept with the case so a replay survives pruning of bot_requests. Untrusted data.
  request_text TEXT,
  -- Today's path: the gate's verdict at queue time, then the final state, plan, outcome and journal snapshots when it settles.
  gate_state TEXT,
  gate_reason TEXT,
  phase2_plan TEXT,
  phase2_outcome TEXT,
  phase2_effects TEXT,
  settled_at TEXT,
  -- The shadow's part. closed_at is set by the first finish (result, timeout, skip or failure); later writes are refused.
  -- Stage results collected before a failure or timeout are kept.
  shadow_at TEXT,
  closed_at TEXT,
  shadow_status TEXT CHECK (shadow_status IS NULL OR shadow_status IN ('done', 'timed_out', 'skipped_rate_pressure', 'skipped_daily_budget', 'failed')),
  shadow_reason TEXT,
  route_scores TEXT,
  route_decision TEXT,
  filler_kind TEXT,
  filler_tool TEXT,
  filler_options TEXT,
  adapter_kind TEXT,
  shadow_alternative TEXT,
  -- The permitted facts the models saw, with the trusted id/name/type mappings used for lookups and the selected before overwrite, so a replay needs no live server.
  facts TEXT,
  -- Pinned versions for replay: code version, prompt hashes, generated tool schema hash, thresholds, requested and answering models.
  versions TEXT,
  timings TEXT,
  -- Labels for later stages. Kept apart: what the requester decided, what the execution did, what a reviewer says the request meant.
  requester_decision TEXT,
  execution_state TEXT,
  reviewed_meaning TEXT,
  label_source TEXT,
  label_evidence TEXT,
  labeled_at TEXT
);
CREATE INDEX shadow_runs_created ON shadow_runs(created_at);
