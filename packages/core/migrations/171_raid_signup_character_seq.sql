-- Highest event-owner decision sequence applied by a character update on each raid signup.
-- Nullable so pre-171 rows, raids without an event, and prior Workers stay valid.
ALTER TABLE signups ADD COLUMN character_decision_seq INTEGER CHECK (character_decision_seq IS NULL OR character_decision_seq > 0);
