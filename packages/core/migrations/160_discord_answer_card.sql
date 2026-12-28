-- Save the validated display data with the answer so a retry needs no model call.
ALTER TABLE bot_requests ADD COLUMN answer_card TEXT;
