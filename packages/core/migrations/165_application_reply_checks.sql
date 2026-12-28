-- Check up to 20 applicant threads per sweep. Check the least recent threads first.
ALTER TABLE application_questions ADD COLUMN last_checked_at TEXT;
