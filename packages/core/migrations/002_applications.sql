CREATE TABLE application_drafts (
  token       TEXT PRIMARY KEY,
  payload     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

ALTER TABLE applications ADD COLUMN discord_username TEXT;
ALTER TABLE applications ADD COLUMN second_role TEXT;
ALTER TABLE applications ADD COLUMN absences TEXT;
ALTER TABLE applications ADD COLUMN about TEXT;
ALTER TABLE applications ADD COLUMN anything_else TEXT;
