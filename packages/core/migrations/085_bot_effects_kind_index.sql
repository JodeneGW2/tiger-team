-- The react tool reads the newest reactions of the whole server (kind = 'react', newest first, last 7 days).
-- The other indexes of bot_effects start with the channel, the member or the request, so this read had no index.
CREATE INDEX bot_effects_kind ON bot_effects(kind, reserved_at);
