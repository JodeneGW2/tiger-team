-- Highest event-owner decision sequence projected onto each raid signup and withdrawal receipt.
-- Both columns stay nullable so pre-170 rows, raids without an event, and a prior Worker stay valid.
ALTER TABLE signups ADD COLUMN event_decision_seq INTEGER CHECK (event_decision_seq IS NULL OR event_decision_seq > 0);
ALTER TABLE raid_withdrawals ADD COLUMN event_decision_seq INTEGER CHECK (event_decision_seq IS NULL OR event_decision_seq > 0);
