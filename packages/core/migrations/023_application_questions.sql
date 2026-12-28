-- Follow-up questions to an applicant and their answers. The applicant
-- answers with the button on the question, because the bot cannot read
-- ordinary thread messages; each answer is posted for the recruitment team.
CREATE TABLE application_questions (
  id              INTEGER PRIMARY KEY,
  application_id  INTEGER NOT NULL REFERENCES applications(id),
  -- The ask job's key, so a retried job records the question once.
  job_key         TEXT NOT NULL UNIQUE,
  asked_by        TEXT NOT NULL,
  question        TEXT NOT NULL,
  asked_at        TEXT NOT NULL,
  answer          TEXT,
  answered_at     TEXT
);
CREATE INDEX idx_application_questions_application ON application_questions(application_id);
