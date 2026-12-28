-- The Jev scores again after the applicant answers questions in their
-- thread: the form plus every answered question. The form-only scores stay
-- in `summary`, so the card can show both.
ALTER TABLE applications ADD COLUMN thread_scores TEXT;
