-- Survey campaigns (apps/bot/src/survey.ts): GM-written surveys for the guild. A monthly draft and any number of on-demand surveys.
-- The old monthly survey (survey_responses) stays as it was; nothing here changes its rows.

-- Surveys are on for everyone by default. A member turns them off with the "Surveys off" button or `/me settings surveys:Off`.
ALTER TABLE members ADD COLUMN survey_optout INTEGER NOT NULL DEFAULT 0 CHECK (survey_optout IN (0, 1));

-- Keep an Off that the member chose before this change: survey_optin = 0 only counts when the member once had the survey on, which shows in a
-- saved answer or in an old invitation job (`survey:YYYY-MM:<member id>`). Every other member starts On.
UPDATE members SET survey_optout = 1
WHERE survey_optin = 0
  AND (EXISTS (SELECT 1 FROM survey_responses r WHERE r.member_id = members.id)
    OR EXISTS (SELECT 1 FROM jobs j WHERE j.id GLOB 'survey:[0-9][0-9][0-9][0-9]-[0-9][0-9]:*' AND substr(j.id, 16) = members.id));

-- One row for each survey. questions is a JSON array of up to 5 questions, each {"kind":"rating"|"choice"|"written","text":...} and for a choice
-- also "options". version counts edits and state changes: a signed control carries it, so an old card cannot change a newer draft.
-- A draft sends nothing. Only the GM's confirmed Send moves it to open, and the same statement batch records who gets it.
CREATE TABLE survey_campaigns (
  id                   TEXT PRIMARY KEY CHECK (length(id) BETWEEN 6 AND 12),
  kind                 TEXT NOT NULL CHECK (kind IN ('monthly', 'on_demand')),
  period               TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  title                TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  questions            TEXT NOT NULL CHECK (json_valid(questions) AND json_type(questions) = 'array' AND json_array_length(questions) BETWEEN 1 AND 5),
  audience             TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'gm', 'officer', 'raider', 'founding', 'trial', 'reserve', 'member', 'onyx', 'amber')),
  state                TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'open', 'closed', 'skipped')),
  version              INTEGER NOT NULL DEFAULT 1,
  created_by           TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  sent_by              TEXT,
  sent_at              TEXT,
  expires_at           TEXT,
  closed_at            TEXT,
  results_delivered_at TEXT,
  results_attempts     INTEGER NOT NULL DEFAULT 0,
  CHECK (state NOT IN ('open', 'closed') OR (sent_at IS NOT NULL AND expires_at IS NOT NULL))
);
-- One monthly survey for each month. On-demand surveys are not limited, so two can run in the same month.
CREATE UNIQUE INDEX uq_survey_monthly ON survey_campaigns(period) WHERE kind = 'monthly';
CREATE INDEX idx_survey_campaigns_state ON survey_campaigns(state, expires_at);

-- Who gets the survey: the list the GM saw in the preview, saved by the same batch that opens the survey. invited_at is set when the invite DM
-- is queued, so a tick that stopped halfway finishes the rest and never sends a second invite (the DM job id holds the campaign and the member).
CREATE TABLE survey_recipients (
  campaign_id TEXT NOT NULL REFERENCES survey_campaigns(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  invited_at  TEXT,
  PRIMARY KEY (campaign_id, member_id)
);
CREATE INDEX idx_survey_recipients_pending ON survey_recipients(campaign_id) WHERE invited_at IS NULL;

-- One answer set for each member and survey, so a member can change it until the survey closes. answers is a JSON array with one entry for each
-- question: the rating (1 to 5), the index of the chosen option, or the written text. Results never show the member.
CREATE TABLE survey_answers (
  campaign_id TEXT NOT NULL REFERENCES survey_campaigns(id),
  member_id   TEXT NOT NULL REFERENCES members(id),
  answers     TEXT NOT NULL CHECK (json_valid(answers) AND json_type(answers) = 'array'),
  answered_at TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (campaign_id, member_id)
);
