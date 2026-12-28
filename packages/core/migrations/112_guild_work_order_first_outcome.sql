-- The first outcome of a work order command.
--
-- Migration 111 recorded only the commands that changed an order. A refusal wrote
-- nothing, so a refused command id could be judged again after the order moved
-- on, and it could be reused for another action or order. A success returned the
-- order as it was at the retry, not as it was at the first answer.
--
-- Now every command that carries an id leaves one row: its outcome (ok or
-- refused), the reason of a refusal, and for a success the order as the first
-- answer showed it. The row is written in the same transaction as the guarded
-- change. order_id has no foreign key: a refusal of an unknown order records the
-- id that was asked for.
--
-- A row from migration 111 is a success and has no stored order. Its replay reads
-- the order as it is. D1 keeps these rows for 14 days (see work-orders.ts).
CREATE TABLE guild_work_order_actions_v2 (
  member_id   TEXT NOT NULL REFERENCES members(id),
  command_id  TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('claim', 'ready', 'complete', 'cancel', 'release')),
  order_id    TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('ok', 'refused')),
  reason      TEXT,
  response    TEXT,
  token       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (member_id, command_id)
);

INSERT INTO guild_work_order_actions_v2 (member_id, command_id, action, order_id, outcome, reason, response, token, created_at)
SELECT member_id, command_id, action, order_id, 'ok', NULL, NULL, token, created_at FROM guild_work_order_actions;

DROP TABLE guild_work_order_actions;

ALTER TABLE guild_work_order_actions_v2 RENAME TO guild_work_order_actions;

CREATE INDEX idx_guild_work_order_actions_created ON guild_work_order_actions(created_at);
