import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { signRequestHook } from "@tiger/core/request-hooks";
import { handleRequest, type Env } from "../src/index.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import fake from "./fake-discord/api.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";

const NOW = "2026-10-03T12:00:00.000Z";

const BOT = "100000000000000001";

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const OFFICER = "400000000000000001";

const SECRET = "synthetic-mention-hook-secret";

test("a repeated signed HTTP mention is saved and queued once without a GitHub repository call", async t => {
  const { database, d1 } = openMigratedDatabase();
  const fakeDb = new DatabaseSync(":memory:");
  fakeDb.exec(readFileSync(new URL("./fake-discord/migrations/0001_calls.sql", import.meta.url), "utf8"));
  const fakeEnv = { FAKE_DB: new SqliteD1(fakeDb) };
  fakeDb.prepare("INSERT INTO state(key, value) VALUES ('admin_guild', ?)").run(GUILD);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; database.close(); fakeDb.close(); });
  database.prepare("INSERT INTO members(id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1, PUBLIC_SITE_ORIGIN: "https://mention.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_CLIENT_SECRET: "local-client-secret", DISCORD_BOT_TOKEN: "local-bot-token",
    DISCORD_APPLICATIONS_CHANNEL_ID: CHANNEL, DISCORD_APPLY_CHANNEL_ID: CHANNEL,
    DISCORD_TRIAL_ROLE_ID: "300000000000000002", DISCORD_RAID_CHANNEL_ID: CHANNEL, DISCORD_REVIEW_CHANNEL_ID: CHANNEL,
    FILES: { async get() { return null; } }, FORM_SECRET: "local-form-secret-at-least-32-characters",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("The hook makes no model call."); } },
    AI_GATEWAY_NAME: "default", AI_REVIEW_MODEL: "local", 
    DISCORD_MENTION_HOOK_SECRET: SECRET,
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN,
    DISCORD_FAKE: { async fetch(input, init) { return fake.fetch(input instanceof Request ? input : new Request(input, init), fakeEnv); } },
  });

  async function hook(path: string, body: string, secret: string): Promise<Response> {
    const timestamp = String(Date.parse(NOW) / 1_000);

    const request = new Request(`https://mention.test${path}`, { method: "POST", body, headers: {
      "X-Hook-Timestamp": timestamp, "X-Hook-Signature": await signRequestHook(secret, timestamp, body),
    } });

    return handleRequest(request, env, { waitUntil() {} }, undefined, fetch, () => new Date(NOW));
  }

  const body = JSON.stringify({ id: "500000000000000001", guild_id: GUILD, channel_id: CHANNEL,
    content: `<@!${BOT}> when is raid?`, author: { id: OFFICER, username: "Officer" }, mentions: [{ id: BOT }],
  });

  assert.equal((await hook("/hooks/discord-mention", body, SECRET)).status, 200);
  assert.equal((await hook("/hooks/discord-mention", body, SECRET)).status, 200);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM bot_requests").get()?.count, 1, "a repeated hook keeps one request");
  assert.deepEqual({ ...database.prepare("SELECT owner, state, loop FROM bot_runs").get() }, { owner: "runner", state: "queued", loop: "agent" });
  assert.equal(fakeDb.prepare("SELECT COUNT(*) AS count FROM calls WHERE path LIKE '/repos/%'").get()?.count, 0);
  assert.equal(fakeDb.prepare("SELECT COUNT(*) AS count FROM calls WHERE path = ? AND method = 'POST'").get(`/api/v10/channels/${CHANNEL}/messages`)?.count, 0, "the hook posts no answer");

  assert.equal((await handleRequest(new Request("https://mention.test/hooks/discord-mention"), env, { waitUntil() {} }, undefined, fetch)).status, 405);
});
