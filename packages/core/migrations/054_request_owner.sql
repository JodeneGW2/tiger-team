-- Stage C owner decision (design brief 2026-10-09-clef-routes-stage-c): which
-- path owns a request is decided once at the gate and never recomputed.
-- pilot_mode is the request's effective mode, captured at the gate from
-- FREE_TEXT_MODE, or from the test-stage override; every later step reads it.
ALTER TABLE bot_requests ADD COLUMN owner TEXT CHECK (owner IS NULL OR owner IN ('proposal', 'phase2'));
ALTER TABLE bot_requests ADD COLUMN pilot_mode TEXT;
-- The question's candidates as offered (id and full name), so the delivered message lists the full names while the
-- buttons carry compact numbered labels, and a resumed delivery lists the same names.
ALTER TABLE clarification_bindings ADD COLUMN candidates TEXT;
