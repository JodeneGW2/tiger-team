-- The question's message in the applicant's thread. The bot reads the
-- applicant's replies after it (Message Content intent) to tell the
-- recruitment team when they answer.
ALTER TABLE application_questions ADD COLUMN message_id TEXT;
