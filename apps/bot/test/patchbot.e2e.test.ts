import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { type Env } from "../src/index.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { feed, feedItem, patchbotFixture } from "./patchbot-fixture.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";

test("scheduled Worker posts new Forever news through the fake Discord once", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });

  const env: Env = {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...at.env,
    PUBLIC_SITE_ORIGIN: "https://patchbot.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET: "local-form-secret-at-least-32-characters",
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Patchbot must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });

  async function scheduled(time: string): Promise<void> {
    await worker.scheduled({ scheduledTime: Date.parse(time) }, env);
  }

  await at.setFeed(feed(feedItem(1, "Forever", "2026-10-03T21:00:00Z")));
  await scheduled("2026-10-03T21:40:00Z");
  assert.equal(at.posts().length, 1);
  await at.setFeed(feed(feedItem(1), feedItem(2), feedItem(3, "WoW")));
  await scheduled("2026-10-03T22:00:00Z");
  assert.equal(at.feedCalls(), 1);
  await scheduled("2026-10-03T22:10:00Z");
  await scheduled("2026-10-03T22:30:00Z");
  assert.equal(at.feedCalls(), 2);
  assert.equal(at.posts().length, 2);
  assert.equal(at.database.prepare("SELECT state FROM patchbot_items WHERE id = '2'").get()?.["state"], "posted");
});
