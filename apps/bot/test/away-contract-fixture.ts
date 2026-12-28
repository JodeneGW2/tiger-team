import type { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import type { D1Database } from "@tiger/core/d1-types";
import type { CalendarEnv } from "../src/addon-calendar.ts";
import type { WithDb } from "./run-effect.ts";

export const GUILD_ID = "200000000000000001";

export const addonReplySchema = Schema.Struct({
  outcome: Schema.Literals(["applied", "refused"]),
  reason: Schema.String,
  message: Schema.String,
  event_id: Schema.String,
  result: Schema.String,
});

export function seedAwayMembers(database: DatabaseSync, owner: string, other: string, plain: string, former: string) {
  for (const [id, rank, leftAt] of [
    [owner, "raider", null],
    [other, "officer", null],
    [plain, "member", null],
    [former, "raider", "2026-12-10T00:00:00.000Z"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)")
      .run(id, `Member ${id.slice(-1)}`, rank, "2026-09-01T00:00:00.000Z", leftAt);
  }
}

export function awayCalendar(db: D1Database, secret: string): WithDb<CalendarEnv> {
  return {
    DB: db,
    FORM_SECRET: secret,
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: "500000000000000001" }),
    EVENT_OBJECT: { getByName() { throw new Error("Away tests must not touch event objects"); } },
  };
}

export const discordTransport: typeof fetch = async input => {
  const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
  const member = new RegExp(`^/guilds/${GUILD_ID}/members/(\\d+)$`, "u").exec(path)?.[1];

  if (path === `/guilds/${GUILD_ID}`) return Response.json({ owner_id: "400000000000000099" });

  if (member !== undefined) {
    return Response.json({ user: { id: member, username: `user_${member.slice(-1)}` }, roles: [], nick: null });
  }

  return new Response("{}", { status: 404 });
};
