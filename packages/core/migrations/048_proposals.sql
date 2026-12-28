-- Proposal review for model-generated actions (design brief
-- 2026-10-09-clef-routes-proposal-review). A proposal names one exact change
-- per alternative, with the resource values before and after. The requester's
-- click claims one alternative and binds it to one execution key; the handler
-- runs later under that key. Nothing changes until a claim.
--
-- One proposal per request, over every state: a retry is a new request.
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  original_text TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('shown', 'claimed', 'applying', 'applied', 'failed', 'uncertain', 'declined', 'expired', 'stale', 'refused', 'abandoned')),
  chosen_id TEXT,
  execution_key TEXT UNIQUE,
  attempt_token TEXT,
  job_enqueued INTEGER NOT NULL DEFAULT 0 CHECK (job_enqueued IN (0, 1)),
  outcome_evidence TEXT,
  outcome_reason TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  finished_at TEXT
);
CREATE INDEX proposal_recovery ON proposals(state, job_enqueued);

CREATE TABLE proposal_alternatives (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  detail TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  before_state TEXT NOT NULL,
  after_state TEXT NOT NULL,
  limits TEXT NOT NULL
);
