-- The unified bot loop (docs/bot-loop.md). It is off until the `bot_loop` settings row turns it on.
--
-- One row for each request that reached the chat answer step. `pipeline` pins the path of the request,
-- so a later change of the setting cannot move a running request. `side` is the one-way lock:
-- 'open' (start), then 'private' (a Private or Act tool ran) or 'outside' (an Outside tool ran, or the
-- request held outside content at intake). The Worker sets the side before the tool runs. The trigger
-- below stops any change after the first one.
-- `intake` is a digest of what the mention pointed at (reply target, links, images). The Worker saves it once,
-- before a tool runs. A retry with another intake does not reuse the saved work.
CREATE TABLE bot_loop_requests (
  request_id TEXT PRIMARY KEY,
  pipeline   TEXT NOT NULL CHECK (pipeline IN ('legacy', 'unified')),
  side       TEXT NOT NULL DEFAULT 'open' CHECK (side IN ('open', 'private', 'outside')),
  intake     TEXT,
  created_at TEXT NOT NULL
);

CREATE TRIGGER bot_loop_side_final BEFORE UPDATE OF side ON bot_loop_requests
WHEN old.side != 'open' AND new.side != old.side
BEGIN
  SELECT RAISE(ABORT, 'The side of a request is final.');
END;

-- Queued effects of one request: a reaction, a GIF post, and the Act intents (a memory fact, a change
-- hand-off). A tool only queues. finishRequest sends the reaction and the GIF after the text, and commits
-- an Act intent only when the request ended on the private side.
-- `status`: pending (queued), sending (saved before the remote call), sent, committed (an Act intent that
-- was applied), cancelled, failed, uncertain (the outcome of the send is unknown, so it is never sent again).
-- A scheduled meme is a 'gif' row too (member_id 'meme', no target message): it shares the channel interval.
CREATE TABLE bot_effects (
  effect_key         TEXT PRIMARY KEY,
  request_id         TEXT NOT NULL,
  call_id            TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('react', 'gif', 'remember', 'change')),
  channel_id         TEXT NOT NULL,
  member_id          TEXT NOT NULL,
  target_message_id  TEXT,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'committed', 'cancelled', 'failed', 'uncertain')),
  payload            TEXT NOT NULL CHECK (json_valid(payload)),
  provider           TEXT CHECK (provider IN ('giphy', 'klipy')),
  link               TEXT,
  quota_day          TEXT,
  reserved_at        TEXT NOT NULL,
  send_started_at    TEXT,
  sent_at            TEXT,
  discord_message_id TEXT,
  UNIQUE (request_id, call_id)
);

-- One live reaction for each message, one live GIF and one live change hand-off for each request.
CREATE UNIQUE INDEX bot_effects_one_reaction ON bot_effects(target_message_id)
  WHERE kind = 'react' AND status NOT IN ('cancelled', 'failed');
CREATE UNIQUE INDEX bot_effects_one_gif ON bot_effects(request_id)
  WHERE kind = 'gif' AND status NOT IN ('cancelled', 'failed');
CREATE UNIQUE INDEX bot_effects_one_change ON bot_effects(request_id)
  WHERE kind = 'change' AND status != 'cancelled';

-- The channel interval, the daily count of a member, and the 60-day list of GIFs that were posted.
CREATE INDEX bot_effects_channel ON bot_effects(channel_id, kind, reserved_at);
CREATE INDEX bot_effects_member_day ON bot_effects(member_id, kind, quota_day);
CREATE INDEX bot_effects_link ON bot_effects(provider, link);
CREATE INDEX bot_effects_request ON bot_effects(request_id, status);
