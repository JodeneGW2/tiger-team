-- Stage C clarification handoff (design brief 2026-10-09-clef-routes-stage-c,
-- "Clarification: durable handoff"). One binding per clarification, stored in
-- the same batch that opens it: the field the question is about, the filler's
-- options as returned, the targets the adapter already accepted, and the work
-- key. The answer is copied here from the clarification row's own record
-- (chosen_id and the immutable choice), so a crash after consumption resumes
-- without the click and without a model call.
CREATE TABLE clarification_bindings (
  clarification_id TEXT PRIMARY KEY REFERENCES clarifications(id),
  request_id TEXT NOT NULL UNIQUE,
  field TEXT NOT NULL,
  tool TEXT NOT NULL,
  filled_options TEXT NOT NULL,
  work_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'shown', 'refused', 'declined', 'expired')),
  chosen_choice_id TEXT,
  meaning TEXT,
  outcome_reason TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  finished_at TEXT
);
