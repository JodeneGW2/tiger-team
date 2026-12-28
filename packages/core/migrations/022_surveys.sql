-- The monthly member survey (doc 09, "Member sentiment"): opt-in only, three
-- questions from 1 to 5 and one free-text answer. The member id is kept only
-- so a member can change their answer; results are shown as totals.
CREATE TABLE survey_responses (
  period       TEXT NOT NULL,
  member_id    TEXT NOT NULL REFERENCES members(id),
  time_used    INTEGER NOT NULL CHECK (time_used BETWEEN 1 AND 5),
  expectations INTEGER NOT NULL CHECK (expectations BETWEEN 1 AND 5),
  fairness     INTEGER NOT NULL CHECK (fairness BETWEEN 1 AND 5),
  comment      TEXT,
  answered_at  TEXT NOT NULL,
  PRIMARY KEY (period, member_id)
);
