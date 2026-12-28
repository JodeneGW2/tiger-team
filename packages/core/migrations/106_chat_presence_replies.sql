-- Unprompted text replies in normal chat (docs/chat-presence.md). `replied` is 1 when the bot posted a text
-- reply for this look. A reply has its own daily limit, and it keeps the channel quiet like a reaction does.
ALTER TABLE chat_presence ADD COLUMN replied INTEGER NOT NULL DEFAULT 0 CHECK (replied IN (0, 1));
