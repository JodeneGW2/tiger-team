import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

export const unreadDiscord = withDiscordGlobalLimit(async () => new Response(null, { status: 404 }), createDiscordGlobalLimit());
