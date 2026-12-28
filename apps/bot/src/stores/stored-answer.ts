export const DELIVERED_ANSWER = "CASE WHEN r.reply_id IS NULL OR r.state IN ('failed', 'capped') THEN NULL ELSE r.conversation_text END";

export const SHOWN_ANSWER = `COALESCE(${DELIVERED_ANSWER}, (SELECT content FROM bot_messages WHERE message_id = r.reply_id AND direction = 'posted'))`;
