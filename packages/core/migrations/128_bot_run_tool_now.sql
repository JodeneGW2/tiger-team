-- The progress line of a bot run shows what the bot does now. `bot_runs.tool_now` holds the line of the tool call that started last,
-- saved by the tool API when a call starts (apps/bot/src/bot-progress.ts, `toolLine`). NULL until the first tool call.
ALTER TABLE bot_runs ADD COLUMN tool_now TEXT;
