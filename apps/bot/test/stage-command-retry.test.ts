import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { signCommandId, type CommandContext } from "../src/command-context.ts";
import type { PrepDraftApprovalEnv } from "../src/prep-draft-approval.ts";
import { preparePrepDraftComponent } from "../src/prep-draft-commands.ts";
import { day, shiftDates } from "./e2e-dates.ts";
import fake from "./fake-discord/api.ts";
import { stageCommandToken, STAGE_RETRY_TOKEN } from "./stage-command-cases.ts";
import { type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { createDiscordGlobalLimit, discordFetchWithRetry, withDiscordGlobalLimit } from "@tiger/core/discord";

const decodeMember = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Schema.String), nick: Schema.String }));

const decodeMessage = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String, channel_id: Schema.String, content: Schema.optional(Schema.String) }));

const decodeError = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String, code: Schema.Finite }));

const decodeReply = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }));

test("the stage retries withdraw after a rate limit in either command order", async () => {
  for (const paths of [["events browse", "raid withdraw"], ["raid withdraw", "events browse"]]) {
    const { database, transport } = openFakeDiscord();

    try {
      for (const [index, path] of paths.entries()) {
        const token = stageCommandToken(path, index + 1);
        const url = `https://discord.test/api/v10/webhooks/100000000000000001/${token}/messages/@original`;
        const response = await runPure(discordFetchWithRetry(withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), url, { method: "PATCH", body: JSON.stringify({ content: "Saved." }) }));

        assert.equal(response.status, 200);
        const calls = database.prepare("SELECT status FROM calls WHERE path = ? ORDER BY seq").all(new URL(url).pathname);

        assert.deepEqual(calls.map(call => call.status), path === "raid withdraw" ? [429, 200] : [200]);

        if (path === "raid withdraw") assert.equal(token, STAGE_RETRY_TOKEN);
      }
    } finally { database.close(); }
  }
});

test("a fake role add or remove makes few D1 queries, so a deferred rank reply fits the waitUntil limit", async () => {
  const { database, env } = openFakeDiscord();
  const call = async (method: string, path: string, body: string | null = null) => fake.fetch(new Request(`https://discord.test/api/v10/guilds/1/members/400000000000000006${path}`, { method, body }), env);

  try {
    await call("PATCH", "", JSON.stringify({ nick: "Kept" }));
    assert.equal((await call("PUT", "/roles/111")).status, 204);
    assert.equal((await call("PUT", "/roles/222")).status, 204);
    assert.equal((await call("DELETE", "/roles/111")).status, 204);

    const member = decodeMember(await (await call("GET", "")).json());

    assert.deepEqual(member.roles, ["222"]);
    assert.equal(member.nick, "Kept");
  } finally { database.close(); }
});

function openFakeDiscord() {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("./fake-discord/migrations/0001_calls.sql", import.meta.url), "utf8"));
  const env = { FAKE_DB: new SqliteD1(database) };
  const transport: typeof fetch = (input, init) => fake.fetch(input instanceof Request ? input : new Request(input, init), env);

  return { database, env, transport };
}

async function seedBossMessage(discord: ReturnType<typeof openFakeDiscord>, channel: string, timestamp: string) {
  assert.equal((await fake.fetch(new Request("https://fake.test/__channel-context", {
    method: "POST",
    body: JSON.stringify([{
      id: "500000000000000003", channel_id: channel, guild_id: "700000000000000001",
      author: { id: "700000000000000002", username: "Tiger Team" }, type: 0,
      content: "PREP · Boss One", timestamp, edited_timestamp: null,
    }]),
  }), discord.env)).status, 204);
}

test("fake Discord single-message GET returns posted or seeded messages in the same channel and 404 otherwise", async t => {
  const discord = openFakeDiscord();
  t.after(() => discord.database.close());
  const channel = "300000000000000004";
  const otherChannel = "300000000000000005";
  const missing = await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/500000000000000003`);
  assert.equal(missing.status, 404);
  assert.deepEqual(decodeError(await missing.json()), { message: "Unknown Message", code: 10008 });

  const createdRes = await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: "Posted boss message" }),
  });

  assert.equal(createdRes.status, 200);
  const created = decodeMessage(await createdRes.json());
  const fetched = await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/${created.id}`);
  assert.equal(fetched.status, 200);
  assert.deepEqual(decodeMessage(await fetched.json()), { id: created.id, channel_id: channel, content: "Posted boss message" });
  assert.equal((await discord.transport(`https://discord.com/api/v10/channels/${otherChannel}/messages/${created.id}`)).status, 404);

  discord.database.prepare("INSERT INTO state (key, value) VALUES (?, ?)").run(
    `admin_messages:${channel}`,
    JSON.stringify([{ id: "500000000000000010", content: "Admin seeded" }]),
  );
  const adminHit = await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/500000000000000010`);
  assert.equal(adminHit.status, 200);
  assert.deepEqual(decodeMessage(await adminHit.json()), { id: "500000000000000010", channel_id: channel, content: "Admin seeded" });
  assert.equal((await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/500000000000000011`)).status, 404);

  await seedBossMessage(discord, channel, "2026-09-22T18:00:00.000Z");
  const contextHit = await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/500000000000000003`);
  assert.equal(contextHit.status, 200);
  assert.deepEqual(decodeMessage(await contextHit.json()), { id: "500000000000000003", channel_id: channel, content: "PREP · Boss One" });
  assert.equal((await discord.transport(`https://discord.com/api/v10/channels/${otherChannel}/messages/500000000000000003`)).status, 404);

  assert.equal((await fake.fetch(new Request("https://fake.test/__channel-context", { method: "POST", body: "[]" }), discord.env)).status, 204);
  assert.equal((await discord.transport(`https://discord.com/api/v10/channels/${channel}/messages/500000000000000003`)).status, 404);
});

test("stage prep draft approval rejects a missing or misplaced seeded boss message and succeeds when seeded in the prep channel", async t => {
  const { database, d1 } = openMigratedDatabase();
  const discord = openFakeDiscord();
  t.after(() => { database.close(); discord.database.close(); });
  database.exec(shiftDates(readFileSync(new URL("./e2e-seed.sql", import.meta.url), "utf8")));

  const formSecret = "local-test-form-secret-at-least-32-chars";
  const draftId = "600000000000000026";
  const prepChannel = "300000000000000004";
  const otherChannel = "300000000000000005";
  const now = `${day("2026-09-23")}T12:00:00.000Z`;

  database.prepare(`
    INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, message_id, created_at, updated_at)
    VALUES (?, 2, '400000000000000002', 'ready', 'Boss One plan', ?, '["400000000000000003"]', '500000000000000099', ?, ?)
  `).run(draftId, JSON.stringify({ "Boss One": "PREP · Boss One updated" }), now, now);

  const prepEnv: WithDb<PrepDraftApprovalEnv> = {
    DB: d1,
    ASSETS: { async fetch() { return new Response("[]", { status: 200 }); } },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_APPLICATION_ID: "700000000000000002",
    DISCORD_GUILD_ID: "700000000000000001",
    DISCORD_PREP_CHANNEL_ID: prepChannel,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: "300000000000000006",
    FORM_SECRET: formSecret,
    AI: { async run() { return { choices: [{ message: { content: "{}" } }] }; } },
    AI_GATEWAY_NAME: "default",
  };

  // SAFETY: handlePrepDraftComponent reads only PrepDraftApprovalEnv fields.
  const env = prepEnv as WithDb<CommandContext["env"]>;

  const customId = await signCommandId("prep", "approve", draftId, formSecret);

  const approve = async (id: string, token: string): Promise<string> => {
    const response = await runPrepared(env, preparePrepDraftComponent({
      id, type: 3, actorId: "400000000000000002", token, channelId: "300000000000000006",
      customId, values: new Map(), selectedValues: [], messageId: "500000000000000099",
    }, { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(discord.transport, createDiscordGlobalLimit()), now }));

    assert.ok(response);

    return decodeReply(await response.json()).data.content;
  };

  const draftStatus = () => database.prepare("SELECT status FROM prep_ai_drafts WHERE id = ?").get(draftId)?.["status"];
  const prepPatchPaths = () => discord.database.prepare("SELECT path FROM calls WHERE method = 'PATCH' AND path LIKE ? ORDER BY seq").all(`/api/v10/channels/${prepChannel}/messages/%`).map(row => row["path"]);

  assert.match(await approve("800000000000000010", "local-prep-missing"), /Couldn't publish the prep brief/u);
  assert.equal(draftStatus(), "ready");
  assert.deepEqual(prepPatchPaths(), []);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM bot_log_events WHERE key = ?").get(`prep-post-channel-mismatch:2:${prepChannel}`)?.["count"], 1);

  await seedBossMessage(discord, otherChannel, now);
  assert.match(await approve("800000000000000011", "local-prep-wrong-channel"), /Couldn't publish the prep brief/u);
  assert.equal(draftStatus(), "ready");
  assert.deepEqual(prepPatchPaths(), []);

  await seedBossMessage(discord, prepChannel, now);
  assert.equal(await approve("800000000000000012", "local-prep-approve"), "Approved prep brief: https://docs.example/raid");
  assert.equal(draftStatus(), "approved");
  assert.deepEqual(prepPatchPaths(), [
    `/api/v10/channels/${prepChannel}/messages/500000000000000004`,
    `/api/v10/channels/${prepChannel}/messages/500000000000000003`,
  ]);
});
