-- The agent loop (docs/bot-agent-loop.md).
--
-- `bot_runs.loop` pins which loop a runner request uses, once, with the owner: NULL is the loop of step 3 (gate, answer, planner),
-- 'agent' is the Sonnet agent loop with its typed tools. A later change of the flag does not move a request.
ALTER TABLE bot_runs ADD COLUMN loop TEXT CHECK (loop IS NULL OR loop = 'agent');

-- One row for each admin tool call of an agent run. It maps the call to its steps in the change plan of the request, so a call
-- that runs again after a stop finds its steps and its journal rows, and never adds the steps a second time.
-- `first_step` and `steps` name the slice of `discord_admin_requests.operation` that the call owns.
-- `result` is the saved tool result. A call with a result returns it again and touches nothing.
CREATE TABLE agent_admin_calls (
  request_id TEXT NOT NULL REFERENCES discord_admin_requests(message_id),
  call_id    TEXT NOT NULL,
  first_step INTEGER NOT NULL,
  steps      INTEGER NOT NULL,
  result     TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (request_id, call_id)
);

-- The prompt of an agent run, saved when the run builds it. A run that starts again after a stop sends the same prompt, so the
-- agent runtime accepts it as the same run. The system text is not saved: the runtime keeps the first one.
CREATE TABLE agent_prompts (
  request_id TEXT PRIMARY KEY,
  prompt     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Direct messages to the bot (docs/bot-agent-loop.md, "Direct messages"). `dm_channels` lists the DM channels that the bot saw from a
-- guild member in the agent cohort. A reply in such a channel carries no ping, #bot-log gets no link to it, and the history is per channel.
-- `dm_notices` holds one row for each person who is not in the guild and got the one short reply. Nobody gets a second one.
CREATE TABLE dm_channels (
  channel_id TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE dm_notices (
  user_id TEXT PRIMARY KEY,
  sent_at TEXT NOT NULL
);

-- The state that one agent run keeps between calls of the tool API (docs/bot-agent-loop.md, "Tool API"). Each call is a separate HTTP request.
-- kind 'private': the words of a private tool result, so a later web search cannot carry them out. kind 'search': one row for each web search
-- of the run, so the limit of four holds across calls. kinds 'open' and 'look': one row for each page or picture handle that the run read, so each
-- handle is read once and the limit of three holds across calls (`words` holds the call that read it). `call_id` is the model's tool call ID; a repeat of a call adds nothing.
CREATE TABLE agent_run_words (
  request_id TEXT NOT NULL,
  call_id    TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('private', 'search', 'open', 'look')),
  words      TEXT NOT NULL,
  PRIMARY KEY (request_id, call_id)
);
