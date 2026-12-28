-- The first outcome of each calendar command that a member sent from the game
-- (addon/SYNC.md, "Guild calendar in the member installer").
--
-- The installer sends the same command again when it does not know the reply.
-- The row keeps what the rules said the first time. A retry returns that row
-- and never applies the change a second time. A refusal is kept too, so a
-- member who was refused stays refused after the event has changed.
-- A request claims the id first with a 'pending' row, so only one request runs
-- the command. The other request gets the stored outcome, or a retryable answer
-- while the row is pending. A pending row that stays for two minutes is taken
-- over, so a request that died does not block the id.
-- digest is the digest of the command. The same command id with other content
-- is refused with key_conflict and writes no row.
CREATE TABLE addon_calendar_commands (
  member_id   TEXT NOT NULL REFERENCES members(id),
  command_id  TEXT NOT NULL,
  op          TEXT NOT NULL,
  digest      TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('pending', 'applied', 'refused')),
  reason      TEXT NOT NULL,
  message     TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  result      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (member_id, command_id)
);

CREATE INDEX idx_addon_calendar_commands_created ON addon_calendar_commands(created_at);
