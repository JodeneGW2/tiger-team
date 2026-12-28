import * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { runChangelog as runChangelogEffect, type ChangelogEnv } from "../src/changelog.ts";
import { run as runTestEffect, type WithDb } from "./run-effect.ts";

export const runChangelog = (
  env: WithDb<ChangelogEnv>,
  ...rest: Parameters<typeof runChangelogEffect> extends [unknown, ...infer R] ? R : never
): Promise<void> => runTestEffect(env, runChangelogEffect(env, ...rest));

export const CHANNEL = "500000000000000001";

export const T = (minute: number) => `2026-10-26T12:${String(minute).padStart(2, "0")}:00.000Z`;

export const decodeBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }));

interface FakeMessage {
  readonly id: string;
  readonly content: string;
}

export function fakeDiscord(messages: FakeMessage[] = []) {
  const posts: string[] = [];
  const pins: string[] = [];
  const edits: string[] = [];
  let failNext: number | undefined;
  let next = 600_000_000_000_000_000n;

  const transport: typeof fetch = async (input, init) => {
    if (failNext !== undefined) {
      const status = failNext;
      failNext = undefined;

      return Response.json({ message: "failed" }, { status });
    }

    if ((init?.method ?? "GET") === "GET") return Response.json([...messages].reverse().map(message => ({ author: { id: "100000000000000001" }, ...message })));

    if (init?.method === "PUT") {
      pins.push(String(input).split("/").at(-1) ?? "");

      return new Response(null, { status: 204 });
    }

    const { content } = decodeBody(JSON.parse(String(init?.body)));

    if (init?.method === "PATCH") {
      const id = String(input).split("/").at(-1) ?? "";
      const index = messages.findIndex(message => message.id === id);

      if (index < 0) return Response.json({ message: "Unknown Message" }, { status: 404 });
      messages[index] = { id, content };
      edits.push(content);

      return Response.json(messages[index]);
    }

    next += 1n;
    const message = { id: String(next), content };

    messages.push(message);
    posts.push(content);

    return Response.json(message);
  };

  return { posts, pins, edits, messages, transport, failNext(status: number) { failNext = status; } };
}

export function setup(channel: string | null = CHANNEL) {
  const opened = openMigratedDatabase();
  const env: WithDb<ChangelogEnv> = channel === null ? { DB: opened.d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "t" } : { DB: opened.d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "t", DISCORD_CHANGELOG_CHANNEL_ID: channel };
  const posted = () => opened.database.prepare("SELECT key FROM settings WHERE key LIKE 'bot_changelog:%' ORDER BY key").all().map(row => String(row["key"]));

  return { env, posted, database: opened.database };
}
