-- The request and call that cancelled a reminder, so a retry of that call gets its answer again.
-- Older cancellations and cancellations from an older Worker keep NULL.
ALTER TABLE member_reminders ADD COLUMN cancel_request_id TEXT;
ALTER TABLE member_reminders ADD COLUMN cancel_call_id TEXT;
