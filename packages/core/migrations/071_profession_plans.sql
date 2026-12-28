-- Profession plans (docs/professions.md): what each character plans to take in WoW Forever. One plan per character, written
-- only by the member who owns the character. `status` is tentative or confirmed. `flexible` is 1 when the member would switch
-- to cover a guild shortage. `revision` refuses a form that was opened before a later save of the same plan.
CREATE TABLE profession_plans (
  character_id INTEGER PRIMARY KEY REFERENCES characters(id),
  member_id    TEXT NOT NULL REFERENCES members(id),
  status       TEXT NOT NULL CHECK (status IN ('tentative', 'confirmed')),
  flexible     INTEGER NOT NULL DEFAULT 0 CHECK (flexible IN (0, 1)),
  revision     INTEGER NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL,
  write_token  TEXT NOT NULL,
  FOREIGN KEY (character_id, member_id) REFERENCES characters(id, member_id)
);
-- The professions of a plan. `slot` is primary or secondary. `profession` is a catalog code, or `undecided` in the primary slot.
CREATE TABLE profession_plan_entries (
  character_id INTEGER NOT NULL REFERENCES profession_plans(character_id) ON DELETE CASCADE,
  slot         TEXT NOT NULL CHECK (slot IN ('primary', 'secondary')),
  profession   TEXT NOT NULL,
  PRIMARY KEY (character_id, profession)
);
CREATE INDEX idx_profession_plan_entries_profession ON profession_plan_entries(profession, slot);
