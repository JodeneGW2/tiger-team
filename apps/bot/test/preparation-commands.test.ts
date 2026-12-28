import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { deferred } from "./away-fixture.ts";
import { discordCall } from "./discord-call.ts";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { PreparationStore } from "../src/stores/preparation-store.ts";
import { type JobRecord, JobsStore } from "../src/stores/jobs-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { createDiscordGlobalLimit, DiscordHttpError, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { createTelemetry, type TelemetryAttributes } from "@tiger/core/telemetry";
import { consumeJobs, type Env } from "../src/index.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { preparePrepDraftComponent } from "../src/prep-draft-commands.ts";
import { signCommandId } from "../src/command-context.ts";
import { assignCommand, handlePreparationCommand, processPreparationJob, regenerateBrief, runPreparationMaintenance, showPrep, type PreparationEnv } from "../src/preparation-commands.ts";
import type { CommandContext, CommandInput } from "../src/command-context.ts";
import { openMigratedDatabase, requireRow } from "../../../packages/core/test/data-test-adapter.ts";
import { run as runEffect, type WithDb, runPrepared } from "./run-effect.ts";

function seedPreparation(database: DatabaseSync): void {
  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES
      ('lead', 'Raid Lead', 'officer', '["raid_lead"]', '2026-09-01T00:00:00Z'),
      ('raider', 'Raider', 'raider', '[]', '2026-09-01T00:00:00Z'),
      ('social', 'Social', 'member', '[]', '2026-09-01T00:00:00Z'),
      ('left', 'Former member', 'raider', '[]', '2026-09-01T00:00:00Z')
  `).run();
  database.prepare("UPDATE members SET left_at = '2026-09-10T00:00:00Z' WHERE id = 'left'").run();
  database.prepare(`
    INSERT INTO raids (id, starts_at, ends_at, instance, size, status)
    VALUES (1, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, 'planned'),
           (2, '2026-09-16T00:00:00Z', '2026-09-16T02:00:00Z', 'Hyjal Summit', 20, 'done')
  `).run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Rage Winterchill', 1, 'progress')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'raider', 'in', '2026-12-10T00:00:00Z')").run();
  database.prepare(`
    INSERT INTO prep_boss_threads (raid_id, boss, thread_id, message_id, created_at, updated_at)
    VALUES (1, 'Rage Winterchill', 'thread-1', 'message-1', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run();
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at, finished_at)
    VALUES ('preparation:post:boss:1:Rage Winterchill', 'preparation:post:boss:1:Rage Winterchill', 'preparation_post', ?, 'done', 1, '300000000000000001:message-1', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify({ target: "boss", raid_id: 1, boss: "Rage Winterchill", channel_id: "300000000000000001", thread_name: "Prep · Rage Winterchill" }));
  database.prepare(`
    INSERT INTO kb_docs (id, title, source, audience, body_r2_key)
    VALUES ('public-guide', 'Public guide', 'site', 'public', 'public-guide.md'),
           ('member-guide', 'Member guide', 'site', 'members', 'member-guide.md'),
           ('officer-guide', 'Officer guide', 'site', 'officers', 'officer-guide.md')
  `).run();
}

function seedBriefAttempt(database: DatabaseSync, head: string, state = "posting", attempts = 1): void {
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('preparation:post:brief:1', 'preparation:post:brief:1', 'preparation_post', ?, ?, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify({ target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, doc_links: [], actor_id: "lead" }), state, attempts);
  database.prepare(`
    INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at)
    VALUES ('preparation:post:brief:1', ?, ?, 'attempt', '2026-12-10T00:00:00Z')
  `).run(PREP_CHANNEL, head);
}

function clearBossPost(database: DatabaseSync): void {
  database.prepare("DELETE FROM prep_boss_threads").run();
  database.prepare("DELETE FROM jobs WHERE job_key = 'preparation:post:boss:1:Rage Winterchill'").run();
}

function seedStoredBrief(database: DatabaseSync): void {
  database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (1, ?, '500000000000000000', 'https://discord.test/brief', '[]', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')").run(PREP_CHANNEL);
}

function jobIdOf(database: ReturnType<typeof openMigratedDatabase>["database"], jobKey: string): string {
  return String(database.prepare("SELECT id FROM jobs WHERE job_key = ?").get(jobKey)?.["id"]);
}

test("assignment and readiness enforce active membership and ownership in SQL", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, {
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText: "interrupt 2", threadId: "thread-1",
    interactionId: "interaction-assign-1", jobId: "job-assign-1", now: "2026-12-11T00:00:00Z",
  }))), "ok");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, {
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText: "interrupt 2", threadId: "thread-1",
    interactionId: "interaction-assign-1", jobId: "job-assign-1-replay", now: "2026-12-11T00:05:00Z",
  }))), "duplicate");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, {
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText: "interrupt 1", threadId: "thread-1",
    interactionId: "interaction-assign-2", jobId: "job-assign-2", now: "2026-12-11T00:10:00Z",
  }))), "ok");
  assert.equal(database.prepare("SELECT role_text FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").get()?.role_text, "interrupt 1");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T01:00:00Z"))), "ok");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "social" }, 1, "Rage Winterchill", "2026-12-11T01:00:00Z"))), "not_member");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "left" }, 1, "Rage Winterchill", "2026-12-11T01:00:00Z"))), "not_member");
  assert.equal(database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").get()?.read_at, "2026-12-11T01:00:00Z");
  database.close();
});

test("must fail: repeating markReady or /raid ready keeps the first read_at time and reports unchanged", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, {
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText: "interrupt 1", threadId: "thread-1",
    interactionId: "interaction-ready-1", jobId: "job-ready-1", now: "2026-12-11T00:00:00Z",
  }))), "ok");

  const readAt = () => database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").get()?.["read_at"];

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T01:00:00Z"))), "ok");
  assert.equal(readAt(), "2026-12-11T01:00:00Z");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T02:00:00Z"))), "duplicate");
  assert.equal(readAt(), "2026-12-11T01:00:00Z");

  const db: D1Database = d1;
  // SAFETY: synthetic CommandEnv supplies only the D1 binding read by handlePreparationCommand for /raid ready.
  const env = { DB: db } as WithDb<CommandContext["env"]>;

  const runReady = async (id: string, now: string): Promise<string> => {
    const response = await runEffect(env, handlePreparationCommand(
      { id, actorId: "raider", token: "t", channelId: "thread-1", name: "ready", path: ["raid", "ready"], values: new Map([["boss", "Rage Winterchill"]]), users: {} },
      { env, context: { waitUntil: () => {} }, transport: withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport")), createDiscordGlobalLimit()), now },));

    assert.ok(response);

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response.json()).data.content;
  };

  database.prepare("UPDATE assignments SET read_at = NULL WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").run();
  assert.equal(await runReady("900000000000000001", "2026-12-11T01:30:00Z"), "Marked Rage Winterchill ready.");
  assert.equal(readAt(), "2026-12-11T01:30:00Z");
  assert.equal(await runReady("900000000000000002", "2026-12-11T03:00:00Z"), "That plan was marked read already. Nothing was changed.");
  assert.equal(readAt(), "2026-12-11T01:30:00Z");

  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T04:00:00Z"))), "no_raid");
  database.prepare("UPDATE raids SET status = 'planned' WHERE id = 1").run();
  database.prepare("UPDATE members SET left_at = '2026-12-11T04:30:00Z' WHERE id = 'raider'").run();
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T05:00:00Z"))), "not_member");
});

test("only the GM or an officer with the raid_lead duty may assign", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('plain-officer', 'Plain Officer', 'officer', '[\"loot\"]', '2026-09-01T00:00:00Z')").run();

  const input = (name: string) => ({
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText: "interrupt 2", threadId: "thread-1",
    interactionId: `interaction-${name}`, jobId: `job-${name}`, now: "2026-12-11T00:00:00Z",
  });

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "raider" }, input("raider")))), "not_allowed");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "plain-officer" }, input("plain-officer")))), "not_allowed");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM assignments").get()?.n, 0);
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, input("lead")))), "ok");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM assignments").get()?.n, 1);
  database.close();
});

test("expired preparation records are purged", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);

  database.prepare("INSERT INTO preparation_actions (id, interaction_id, actor_id, question, reply_ref, state, created_at, expires_at) VALUES ('ask-1', 'ask-interaction-1', 'social', 'What is the schedule?', 'sealed', 'pending', '2026-12-10T00:00:00Z', '2026-12-10T00:15:00Z')").run();
  await runEffect(d1, Effect.flatMap(PreparationStore, store => store.purgeExpired("2026-12-10T00:16:00Z")));
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM preparation_actions").get()?.count, 0);
  database.close();
});

test("knowledge documents are filtered by active rank before retrieval", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  assert.deepEqual((await runEffect(d1, Effect.flatMap(PreparationStore, store => store.listKnowledgeDocuments({ member_id: "social" })))).map(doc => doc.id), ["member-guide", "public-guide"]);
  assert.deepEqual((await runEffect(d1, Effect.flatMap(PreparationStore, store => store.listKnowledgeDocuments({ member_id: "lead" })))).map(doc => doc.id), ["member-guide", "officer-guide", "public-guide"]);
  assert.deepEqual(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.listKnowledgeDocuments({ member_id: "left" }))), []);
  database.close();
});

test("a long prep brief uses an embed within Discord limits", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details. ".repeat(300); } }; } },
  };

  const posts: unknown[] = [];

  const transport: typeof fetch = async (url, init) => {
    if (init?.method === "GET") {
      return defaultPermissionResponses(new URL(String(url))) ?? Response.json([]);
    }

    posts.push(JSON.parse(String(init?.body)));

    return Response.json({ id: "500000000000000001", channel_id: env.DISCORD_PREP_CHANNEL_ID });
  };

  const result = await runEffect(env, regenerateBrief(env, "lead", { id: 1, instance: "Hyjal Summit", title: "Raid", starts_at: "2026-12-13T02:00:00Z" }, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.ok(result);
  const payload = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.Array(Schema.Struct({ description: Schema.String })) }))(posts[0]);
  const description = payload.embeds[0]?.description;
  assert.ok(description);
  assert.match(payload.content ?? "", /^ \u2060[\u200B\u200C]{64}$/u, "the brief lives in the embed; the text holds only the invisible retry marker");
  assert.ok(description.length <= 4_096);
  assert.ok(description.length > 2_000);
  database.close();
});

test("prep show names a missing channel configuration", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);

  const env = preparationEnv(d1);

  const input: CommandInput = {
    id: "400000000000000001", actorId: "lead", token: "test-token", channelId: null,
    name: "prep", path: ["prep", "show"], values: new Map([["raid", "1"]]), users: {},
  };

  const reply = await runEffect(env, showPrep(env, input, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json());

  assert.match(body.data.content, /DISCORD_PREP_CHANNEL_ID/u);
  database.close();
});

test("prep show prints an equal raid title and instance once", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  database.prepare("UPDATE raids SET title = instance WHERE id = 1").run();

  const env = preparationEnv(d1);

  const input: CommandInput = {
    id: "400000000000000001", actorId: "raider", token: "test-token", channelId: null,
    name: "prep", path: ["prep", "show"], values: new Map([["raid", "1"]]), users: {},
  };

  const reply = await runEffect(env, showPrep(env, input, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json());
  assert.equal(body.data.content.match(/Hyjal Summit/gu)?.length, 1);
  database.close();
});

test("a queued preparation_ask job from before 2.0 completes with no Discord call", async () => {
  const { database, d1 } = openMigratedDatabase();
  const created = await runEffect(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "preparation-automation" }, { id: "old-ask-1", job_key: "preparation:ask:old-ask-1", kind: "preparation_ask", payload: "{}", now: "2026-12-10T00:00:00Z" })));
  const calls: string[] = [];

  const env = preparationEnv(d1);

  const done = await runEffect(env, processPreparationJob(created.job, env, withDiscordGlobalLimit(async input => {
    calls.push(String(input));

    return new Response("{}");
  }, createDiscordGlobalLimit())));

  assert.equal(done, true);
  assert.deepEqual(calls, []);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'old-ask-1'").get()?.["state"], "done");
  database.close();
});

function preparationEnv(d1: D1Database): WithDb<PreparationEnv> {
  return {
    DB: d1,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    FILES: { async get() { return null; } },
    JOBS: { async send() {} },
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_GUILD_ID: "200000000000000001",
    FORM_SECRET: "test-form-secret-at-least-32-chars",
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "test-gateway",
  };
}

function prepChannelEnv(d1: D1Database): WithDb<PreparationEnv> {
  return { ...preparationEnv(d1), DISCORD_PREP_CHANNEL_ID: PREP_CHANNEL };
}

function seedStaleRaider(database: DatabaseSync): void {
  seedPreparation(database);
  seedStoredBrief(database);
  database.prepare("UPDATE members SET display_name = 'stale-raider-alias' WHERE id = 'raider'").run();
  database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'raider', 'Main', 'Raider', 'warrior', 'protection', 'tank', 1),
    (2, 'raider', 'Alt', 'Raider', 'mage', 'frost', 'ranged', 0)`).run();
}

async function queueAssignment(d1: D1Database): Promise<JobRecord> {
  const created = await runEffect(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "preparation-automation" }, { id: "assign-job", job_key: "preparation:assignment:assign-job", kind: "preparation_assignment", payload: JSON.stringify({ raid_id: 1, boss: "Rage Winterchill", member_id: "raider" }), now: "2026-12-11T00:00:00Z" })));
  await runEffect(d1, Effect.flatMap(JobsStore, store => store.markEnqueued({ member_id: "preparation-automation" }, { id: created.job.id, now: "2026-12-11T00:00:00Z" })));

  return created.job;
}

function assignInput(): CommandInput {
  return {
    id: "400000000000000002", actorId: "lead", token: "test-token", channelId: "thread-1",
    name: "assign", path: ["assign"], values: new Map([["member", "raider"], ["boss", "Rage Winterchill"], ["role", "interrupt 2"]]),
    users: { raider: { id: "raider", username: "raider-username" } },
  };
}

test("the assignment reply names the signed-up alt, not the Discord alias", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  database.prepare("UPDATE signups SET character_id = 2 WHERE member_id = 'raider'").run();
  const reply = await runEffect(d1, assignCommand(prepChannelEnv(d1), assignInput(), "2026-12-13T03:00:00Z"));
  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json());

  assert.match(body.data.content, /^Assignment saved for Alt Raider\./u);
  database.close();
});

test("the assignment reply names the current main when the signup has no character", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  const reply = await runEffect(d1, assignCommand(prepChannelEnv(d1), assignInput(), "2026-12-13T03:00:00Z"));
  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json());

  assert.match(body.data.content, /^Assignment saved for Main Raider\./u);
  database.close();
});

test("the boss post lists the signed-up character, and labels the alias when no character is linked", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  database.prepare("UPDATE signups SET character_id = 2 WHERE member_id = 'raider'").run();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('nochar', 'stale-nochar-alias', 'raider', '[]', '2026-09-01T00:00:00Z')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'nochar', 'in', '2026-12-10T00:00:00Z')").run();
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1'), (1, 'Rage Winterchill', 'nochar', 'dispel', 'thread-1')").run();
  const job = await queueAssignment(d1);
  const patches: string[] = [];

  const transport: typeof fetch = async (url, init) => {
    if (init?.method === "PATCH") patches.push(String(JSON.parse(String(init.body)).content));

    if (init?.method === "GET") return Response.json([]);

    return Response.json(String(url).endsWith("/users/@me/channels") ? { id: "dm-1" } : { id: "500000000000000001", channel_id: "dm-1" });
  };

  await runEffect(d1, processPreparationJob(job, prepChannelEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(patches.length, 1);
  assert.match(patches[0] ?? "", /• Alt Raider: interrupt 2/u);
  assert.match(patches[0] ?? "", /• no character linked \(stale-nochar-alias\): dispel/u);
  assert.doesNotMatch(patches[0] ?? "", /stale-raider-alias/u);
  database.close();
});

for (const size of [460, 500]) test(`boss assignments of ${size} characters keep every line that fits and send the full duty`, async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  const duty = "A".repeat(size);

  for (const id of ["raider", "one", "two", "three"]) {
    if (id !== "raider") {
      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', '2026-09-01T00:00:00Z')").run(id, id);
      database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, ?, 'in', '2026-12-10T00:00:00Z')").run(id);
    }

    database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', ?, ?, 'thread-1')").run(id, duty);
  }

  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json([]);

    if (String(input).endsWith("/users/@me/channels")) return Response.json({ id: "600000000000000001" });
    calls.push(String(JSON.parse(String(init?.body)).content));

    return Response.json({ id: "500000000000000001" });
  };

  await runEffect(d1, processPreparationJob(await queueAssignment(d1), prepChannelEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok((calls[0]?.length ?? Infinity) <= 2_000);

  if (size === 460) {
    assert.ok((calls[0]?.length ?? 0) > 1_950);
    assert.equal(calls[0]?.split(duty).length, 5);
    assert.doesNotMatch(calls[0] ?? "", /\/raid plan/u);
  } else assert.match(calls[0] ?? "", /\/raid plan/u);
  assert.ok(calls[1]?.includes(duty));
  database.close();
});

test("an assignment job edits the boss post in its stored channel and sends one direct message", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init));

    if (init?.method === "GET") return Response.json([]);

    return Response.json({ id: String(input).endsWith("/users/@me/channels") ? "600000000000000001" : "500000000000000001" });
  };

  const env = { ...prepChannelEnv(d1), DISCORD_PREP_CHANNEL_ID: "300000000000000099" };
  assert.equal(await runEffect(d1, processPreparationJob(await queueAssignment(d1), env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.deepEqual(calls, [
    'PATCH /api/v10/channels/300000000000000001/messages/message-1 Bot test-token application/json {"content":"PREP · Rage Winterchill\\nAssignments\\n• Main Raider: interrupt 2","allowed_mentions":{"parse":[]}}',
    'POST /api/v10/users/@me/channels Bot test-token application/json {"recipient_id":"raider"}',
    "GET /api/v10/channels/600000000000000001/messages?limit=25 Bot test-token null",
    'POST /api/v10/channels/600000000000000001/messages Bot test-token application/json {"content":"Raid assignment · Rage Winterchill\\ninterrupt 2<marker>","allowed_mentions":{"parse":["users"]}}',
  ]);
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'assign-job'").get() }, { state: "done", result_ref: "600000000000000001:500000000000000001" });
  database.close();
});

test("an assignment direct message whose result is not stored sends the job back for a retry", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json([]);

    if (String(input).endsWith("/channels/600000000000000001/messages")) database.prepare("UPDATE jobs SET state = 'running' WHERE id = 'assign-job'").run();

    return Response.json({ id: String(input).endsWith("/users/@me/channels") ? "600000000000000001" : "500000000000000001" });
  };

  await assert.rejects(runEffect(d1, processPreparationJob(await queueAssignment(d1), prepChannelEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "PreparationRetryError" });
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'assign-job'").get() }, { state: "created", result_ref: null });
  database.close();
});

test("an assignment job fails at once on a refused Discord write or a bad payload, and retries a server error", async () => {
  for (const [status, payload, expected] of [
    [403, undefined, { state: "failed", error: "Discord request failed with status 403 (code 50001)" }],
    [200, "{}", { state: "failed", error: "Preparation job payload is not valid" }],
    [500, undefined, { state: "created", error: null }],
  ] as const) {
    const { database, d1 } = openMigratedDatabase();
    seedStaleRaider(database);
    database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
    const job = await queueAssignment(d1);

    if (payload !== undefined) database.prepare("UPDATE jobs SET payload = ? WHERE id = 'assign-job'").run(payload);

    const transport: typeof fetch = async () => Response.json({ code: 50_001, message: "Missing Access" }, { status });
    const attempt = runEffect(d1, processPreparationJob(job, prepChannelEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    if (status === 500) await assert.rejects(attempt, error => error instanceof Error && error.name === "PreparationRetryError" && error.cause instanceof DiscordHttpError);
    else assert.equal(await attempt, true);

    assert.deepEqual({ ...database.prepare("SELECT state, error FROM jobs WHERE id = 'assign-job'").get() }, expected);
    database.close();
  }

  const { database, d1 } = openMigratedDatabase();
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  const job = await queueAssignment(d1);
  const storeError = new Error("D1_ERROR: transient store failure");
  const transport: typeof fetch = async (input) => Response.json({ id: String(input).endsWith("/users/@me/channels") ? "600000000000000001" : "500000000000000001" });

  await assert.rejects(
    runEffect(
      d1,
      processPreparationJob(job, prepChannelEnv(d1), withDiscordGlobalLimit(transport, createDiscordGlobalLimit())).pipe(
        Effect.provideServiceEffect(JobsStore, Effect.map(JobsStore, store => ({
          ...store,
          startPosting: () => Effect.fail(new D1Failed({ operation: "jobs.startPosting", cause: storeError })),
        }))),
      ),
    ),
    error => error instanceof Error && error.name === "PreparationRetryError" && error.cause === storeError,
  );
  assert.deepEqual({ ...database.prepare("SELECT state, error FROM jobs WHERE id = 'assign-job'").get() }, { state: "created", error: null });
  database.close();
});

test("a permanent preparation failure reports telemetry only while the job still holds its lease", async t => {
  const previousError = console.error;
  const errors: string[] = [];

  console.error = value => { errors.push(String(value)); };

  t.after(() => { console.error = previousError; });

  for (const [leaseLost, state] of [[false, "failed"], [true, "running"]] as const) {
    const { database, d1 } = openMigratedDatabase();
    seedStaleRaider(database);
    database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
    await queueAssignment(d1);
    const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];
    const failures: { readonly area: string; readonly step: string; readonly code: string }[] = [];

    const report = createTelemetry({
      event(name, attributes) { events.push({ name, attributes }); },
      failure(area, step, code) { failures.push({ area, step, code }); },
      step(_area, _step, run) { return run(); },
    });

    const env: Env = {
      ...BOT_ENV_DEFAULTS,
      ...prepChannelEnv(d1),
      AH_FILES: new MemoryAuctionBucket(),
      DISCORD_PUBLIC_KEY: "test-public-key",
      DISCORD_CLIENT_SECRET: "test-client-secret",
      DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
      DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
      DISCORD_TRIAL_ROLE_ID: "300000000000000003",
      DISCORD_RAID_CHANNEL_ID: "300000000000000004",
      DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
      JOBS: { async send() {} },
      JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
      AI_REVIEW_MODEL: "test-model",
      PUBLIC_SITE_ORIGIN: "https://tiger.example.test",
    };

    const transport: typeof fetch = async () => {
      if (leaseLost) database.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = 'assign-job'").run();

      return Response.json({ code: 50_001, message: "Missing Access" }, { status: 403 });
    };

    let acknowledged = 0;

    errors.length = 0;
    await consumeJobs({ messages: [{ body: { id: "assign-job" }, ack() { acknowledged += 1; }, retry() { assert.fail("unexpected retry"); } }] }, env, transport, undefined, report);

    assert.equal(acknowledged, 1);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'assign-job'").get()?.["state"], state);
    assert.equal(errors.filter(line => line.includes("job_error")).length, leaseLost ? 0 : 1);
    assert.deepEqual(events.filter(event => event.name === "job_failed"), leaseLost ? [] : [{ name: "job_failed", attributes: { kind: "preparation_assignment", code: "discord_http_403", final: true } }]);
    assert.deepEqual(failures, leaseLost ? [] : [{ area: "queue", step: "preparation_assignment", code: "discord_http_403" }]);
    database.close();
  }
});

test("a boss thread that Discord already made is adopted, and another thread failure stops the brief", async () => {
  for (const [status, code] of [[400, 160_004], [403, 50_001]] as const) {
    const { database, d1 } = openMigratedDatabase();
    seedPreparation(database);
    clearBossPost(database);
    database.prepare("INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at) VALUES (1, '300000000000000001', '500000000000000009', 'https://discord.test/brief', '[]', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')").run();
    const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), FILES: { async get() { return { async text() { return "Plan."; } }; } } };
    const calls: string[] = [];

    const transport: typeof fetch = async (input, init) => {
      calls.push(discordCall(input, init));

      if (init?.method === "GET") {
        return defaultPermissionResponses(new URL(String(input))) ?? Response.json([]);
      }

      if (String(input).endsWith("/threads")) return Response.json({ code, message: "refused" }, { status });

      return Response.json({ id: "500000000000000001" });
    };

    const brief = runEffect(env, regenerateBrief(env, "lead", { id: 1, instance: "Hyjal Summit", title: "Raid", starts_at: "2026-12-13T02:00:00Z" }, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    if (status === 400) {
      assert.equal(await brief, "https://discord.test/brief");
      assert.equal(database.prepare("SELECT thread_id FROM prep_boss_threads WHERE raid_id = 1").get()?.["thread_id"], "500000000000000001", "a message thread has the id of its starter message");
    } else {
      await assert.rejects(brief, { name: "Error", status: 403, code: 50_001 });
    }

    assert.deepEqual(calls, [
      "GET /api/v10/channels/300000000000000001/messages?limit=25 Bot test-token null",
      'POST /api/v10/channels/300000000000000001/messages Bot test-token application/json {"content":"PREP · Rage Winterchill\\nAssignments\\nNo assignments yet.<marker>","allowed_mentions":{"parse":[]}}',
      'POST /api/v10/channels/300000000000000001/messages/500000000000000001/threads Bot test-token application/json {"name":"Prep · Rage Winterchill · Raid","auto_archive_duration":10080}',
    ], String(status));
    database.close();
  }
});

const BOT_ID = "100000000000000001";

const PREP_CHANNEL = "300000000000000001";

const SAMPLE_RAID = { id: 1, instance: "Hyjal Summit", title: "Raid", starts_at: "2026-12-13T02:00:00Z" } as const;

function snowflakeAt(index: number): string {
  return String(500_000_000_000_000_000n + BigInt(index));
}

const storedMessageBodySchema = looseStruct({
  content: Schema.optional(Schema.String),
  nonce: Schema.optional(Schema.String),
  enforce_nonce: Schema.optional(Schema.Boolean),
});

type StoredMessageBody = typeof storedMessageBodySchema.Type;

interface StoredChannelMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly author: { readonly id: string };
  content?: string;
  embeds?: readonly { readonly description?: string; readonly footer?: { readonly text: string } }[];
}

interface RecordedChannelWrite {
  readonly id: string;
  readonly body: StoredMessageBody;
}

const GUILD_ID = "200000000000000001";

const BOT_ROLE_ID = "800000000000000001";

const VIEW_CHANNEL_BIT = 1n << 10n;

const SEND_MESSAGES_BIT = 1n << 11n;

const READ_MESSAGE_HISTORY_BIT = 1n << 16n;

function defaultPermissionResponses(url: URL, readable = true): Response | null {
  if (url.pathname === `/api/v10/channels/${PREP_CHANNEL}`) {
    return Response.json({ id: PREP_CHANNEL, guild_id: GUILD_ID, type: 0, parent_id: null, permission_overwrites: [] });
  }

  if (url.pathname === `/api/v10/guilds/${GUILD_ID}/roles`) {
    const permissions = VIEW_CHANNEL_BIT | SEND_MESSAGES_BIT | (readable ? READ_MESSAGE_HISTORY_BIT : 0n);

    return Response.json([{ id: GUILD_ID, permissions: "0" }, { id: BOT_ROLE_ID, permissions: String(permissions) }]);
  }

  if (url.pathname === `/api/v10/guilds/${GUILD_ID}/members/${BOT_ID}`) {
    return Response.json({ user: { id: BOT_ID }, roles: [BOT_ROLE_ID] });
  }

  return null;
}

function fakeDiscordChannel(initial: readonly StoredChannelMessage[] = []) {
  const messages: StoredChannelMessage[] = initial.map(message => ({ ...message }));
  const posts: RecordedChannelWrite[] = [];
  const patches: RecordedChannelWrite[] = [];
  const threads: string[] = [];
  const reads: string[] = [];
  let readable = true;
  let nextId = messages.length + 1;

  const list = (url: URL): StoredChannelMessage[] => {
    reads.push(`${url.pathname}${url.search}`);
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const before = url.searchParams.get("before");
    const after = url.searchParams.get("after");
    const ascending = [...messages].sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));

    if (after !== null) {
      const floor = BigInt(after);

      return ascending.filter(message => BigInt(message.id) > floor).slice(0, limit).reverse();
    }

    const descending = ascending.reverse();
    const filtered = before === null ? descending : descending.filter(message => BigInt(message.id) < BigInt(before));

    return filtered.slice(0, limit);
  };

  const append = (body: StoredMessageBody, authorId = BOT_ID): StoredChannelMessage => {
    const id = snowflakeAt(nextId++);

    const stored: StoredChannelMessage = {
      id,
      channel_id: PREP_CHANNEL,
      author: { id: authorId },
    };

    if (body.content !== undefined) stored.content = body.content;

    messages.push(stored);

    return stored;
  };

  const pushNoise = (count: number, authorId = "900000000000000001"): void => {
    for (let index = 0; index < count; index += 1) {
      append({ content: `noise-${index}` }, authorId);
    }
  };

  const handle = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    if (method === "GET" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}/messages`) {
      if (!readable) {
        reads.push(`${url.pathname}${url.search}`);

        return Response.json([]);
      }

      return Response.json(list(url));
    }

    if (method === "GET") {
      const permissionReply = defaultPermissionResponses(url, readable);

      if (permissionReply !== null) return permissionReply;
    }

    if (method === "POST" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}/messages`) {
      const body = Schema.decodeUnknownSync(storedMessageBodySchema)(JSON.parse(String(init?.body)));
      const stored = append(body);
      posts.push({ id: stored.id, body });

      return Response.json(stored);
    }

    if (method === "PATCH" && url.pathname.startsWith(`/api/v10/channels/${PREP_CHANNEL}/messages/`)) {
      const id = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      const body = Schema.decodeUnknownSync(storedMessageBodySchema)(JSON.parse(String(init?.body)));
      patches.push({ id, body });

      return Response.json({ id, channel_id: PREP_CHANNEL });
    }

    if (method === "POST" && url.pathname.endsWith("/threads")) {
      const parts = url.pathname.split("/");
      const messageId = parts[parts.length - 2] ?? "";

      if (threads.includes(messageId)) return Response.json({ code: 160_004, message: "exists" }, { status: 400 });
      threads.push(messageId);

      return Response.json({ id: messageId });
    }

    return Response.json({ message: "unexpected" }, { status: 404 });
  };

  return { messages, posts, patches, threads, reads, append, pushNoise, handle, setReadable(value: boolean) { readable = value; } };
}

test("concurrent officers regenerating the same raid post each message once and never claim none was posted", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead-2', 'Officer Two', 'officer', '[]', '2026-09-01T00:00:00Z')").run();
  const channel = fakeDiscordChannel();
  const firstPostStarted = deferred();
  const releaseFirstPost = deferred();
  let sourceReads = 0;
  const bothLoaded = deferred();

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: {
      async get() {
        sourceReads += 1;

        if (sourceReads === 2) bothLoaded.resolve();

        return {
          async text() {
            await bothLoaded.promise;

            return "Plan details.";
          },
        };
      },
    },
  };

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      firstPostStarted.resolve();
      await releaseFirstPost.promise;
    }

    return channel.handle(input, init);
  };

  const first = runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const second = runEffect(env, regenerateBrief(env, "lead-2", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  const settledPromise = Promise.allSettled([first, second]);

  await firstPostStarted.promise;
  releaseFirstPost.resolve();

  const settled = await settledPromise;
  assert.equal(channel.posts.length, 1, "concurrent officers must not post duplicate briefs");
  assert.equal(settled.filter(result => result.status === "fulfilled").length, 1);
  const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.reason instanceof Error ? rejected[0].reason.name : "", "PreparationPostPendingError");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 1);
  database.close();
});

test("a lost brief acknowledgement beyond 25 messages is discovered and adopted without posting a duplicate", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  channel.pushNoise(5);
  let dropNextPost = true;
  const queued: string[] = [];

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    JOBS: { async send({ id }) { queued.push(id); } },
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if (dropNextPost && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      dropNextPost = false;
      throw new TypeError("connection reset after Discord accepted");
    }

    return response;
  };

  await assert.rejects(
    runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
  );
  assert.equal(channel.posts.length, 1);
  const acceptedId = channel.posts[0]?.id;
  assert.ok(acceptedId);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);

  channel.pushNoise(40);

  await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:00:30Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.deepEqual(queued, []);

  await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(queued.length, 1);
  const discoveredId = queued[0];
  assert.ok(discoveredId);
  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: discoveredId })));
  assert.ok(job);

  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 1, "recovery must adopt the accepted message instead of posting a second copy");
  assert.equal(database.prepare("SELECT message_id FROM prep_briefs WHERE raid_id = 1").get()?.["message_id"], acceptedId);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(discoveredId)?.["state"], "done");
  database.close();
});

test("showPrep reports an in-progress post honestly while another officer holds the claim", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead-2', 'Officer Two', 'officer', '[]', '2026-09-01T00:00:00Z')").run();
  const channel = fakeDiscordChannel();
  const postStarted = deferred();
  const releasePost = deferred();

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      postStarted.resolve();
      await releasePost.promise;
    }

    return channel.handle(input, init);
  };

  const first = runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  await postStarted.promise;

  const secondReply = await runEffect(env, showPrep(env, {
    id: "400000000000000010", actorId: "lead-2", token: "test-token", channelId: null,
    name: "prep", path: ["prep", "show"], values: new Map([["raid", "1"]]), users: {},
  }, "2026-12-10T00:00:10Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const secondBody = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await secondReply.json());
  assert.match(secondBody.data.content, /already in progress/u);
  assert.doesNotMatch(secondBody.data.content, /No plan posted yet/u);

  releasePost.resolve();
  assert.ok(await first);
  assert.equal(channel.posts.length, 1);
  database.close();
});

test("a lost boss starter acknowledgement beyond 25 messages adopts the bot message, ignores spoofed markers, and creates the thread", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  clearBossPost(database);
  seedStoredBrief(database);
  const channel = fakeDiscordChannel();
  channel.pushNoise(3);
  const spoofed = withHiddenMarker({ content: "spoof" }, "tiger-team:job:preparation:post:boss:1:Rage Winterchill");
  let dropBossPost = true;
  const queued: string[] = [];

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    JOBS: { async send({ id }) { queued.push(id); } },
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if (dropBossPost && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      dropBossPost = false;
      throw new TypeError("socket closed after accept");
    }

    return response;
  };

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
  const acceptedId = channel.posts[0]?.id;
  assert.ok(acceptedId);

  channel.append({ content: spoofed.content ?? "" }, "999999999999999999");
  channel.pushNoise(35);

  await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:03:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(queued.length, 1);
  const jobId = queued[0];
  assert.ok(jobId);
  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
  assert.ok(job);

  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 1);
  assert.deepEqual(channel.threads, [acceptedId]);
  const saved = requireRow(database, "SELECT thread_id, message_id FROM prep_boss_threads WHERE raid_id = 1 AND boss = 'Rage Winterchill'", [], Schema.Struct({ thread_id: Schema.String, message_id: Schema.String }));
  assert.deepEqual(saved, { thread_id: acceptedId, message_id: acceptedId });
  database.close();
});

test("an unconfirmed post never reposts when history is empty, reports honestly, and adopts once visible", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  let dropFirstPost = true;
  const queued: string[] = [];

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    JOBS: { async send({ id }) { queued.push(id); } },
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if (dropFirstPost && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      dropFirstPost = false;

      return Response.json({ message: "upstream error" }, { status: 500 });
    }

    return response;
  };

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))));
  const acceptedId = channel.posts[0]?.id;
  assert.ok(acceptedId);

  channel.setReadable(false);
  await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(queued.length, 1);
  const jobId = queued[0];
  assert.ok(jobId);
  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
  assert.ok(job);

  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(jobId)?.["state"], "failed");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`prep-post-unconfirmed:${jobId}`)?.["n"], 1);

  const reply = await runEffect(env, showPrep(env, {
    id: "400000000000000011", actorId: "lead", token: "test-token", channelId: null,
    name: "prep", path: ["prep", "show"], values: new Map([["raid", "1"]]), users: {},
  }, "2026-12-10T00:06:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await reply.json());
  assert.match(body.data.content, /could not be confirmed/u);
  assert.doesNotMatch(body.data.content, /No plan posted yet/u);
  assert.equal(channel.posts.length, 1);

  channel.setReadable(true);
  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:07:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(url, `https://discord.com/channels/200000000000000001/${PREP_CHANNEL}/${acceptedId}`);
  assert.equal(channel.posts.length, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(jobId)?.["state"], "done");
  database.close();
});

test("a definite Discord 4xx refusal discards the claim so a retry posts cleanly", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  let refuseFirst = true;

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    if (refuseFirst && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      refuseFirst = false;

      return Response.json({ code: 50_013, message: "missing permissions" }, { status: 403 });
    }

    return channel.handle(input, init);
  };

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { status: 403, code: 50_013 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);

  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:05Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(url);
  assert.equal(channel.posts.length, 1);
  database.close();
});

test("approved edits patch existing and adopted brief and boss messages without duplicating posts", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  clearBossPost(database);
  const channel = fakeDiscordChannel();
  const briefMsg = channel.append({ content: withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "" }, BOT_ID);
  const bossMsg = channel.append({ content: withHiddenMarker({ content: "old boss" }, "tiger-team:job:preparation:post:boss:1:Rage Winterchill").content ?? "" }, BOT_ID);
  channel.pushNoise(10);

  const env = prepChannelEnv(d1);

  const transport: typeof fetch = async (input, init) => channel.handle(input, init);
  const approved = { body: "Approved brief text", bossPlans: { "Rage Winterchill": "Approved boss plan" } };

  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), approved));
  assert.equal(url, `https://discord.com/channels/200000000000000001/${PREP_CHANNEL}/${briefMsg.id}`);
  assert.equal(channel.posts.length, 0);
  assert.deepEqual(channel.patches.map(patch => patch.id), [briefMsg.id, bossMsg.id]);
  assert.deepEqual(channel.threads, [bossMsg.id]);

  await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:01:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { body: "Updated", bossPlans: { "Rage Winterchill": "Updated boss" } }));
  assert.equal(channel.posts.length, 0);
  assert.equal(channel.patches.length, 4);
  database.close();
});

test("forward recovery resumes across page-cap batches via persisted scan_after cursor", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  const head = channel.append({ content: "before-post" }, BOT_ID);
  channel.pushNoise(1_050);
  const accepted = channel.append({ content: withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "" }, BOT_ID);
  const queued: string[] = [];

  seedBriefAttempt(database, head.id);

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    JOBS: { async send({ id }) { queued.push(id); } },
  };

  const transport: typeof fetch = async (input, init) => channel.handle(input, init);
  const firstJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(firstJob);

  await assert.rejects(runEffect(env, processPreparationJob(firstJob, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "JobRetryError" });
  const paused = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.equal(paused?.state, "created");
  const attempt = database.prepare("SELECT scan_after FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1' AND channel_id = ?").get(PREP_CHANNEL);
  assert.equal(attempt?.["scan_after"], snowflakeAt(1_001));
  assert.equal(channel.reads.length, 10);

  assert.ok(paused);
  assert.equal(await runEffect(env, processPreparationJob(paused, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.reads.length, 11);
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT message_id FROM prep_briefs WHERE raid_id = 1").get()?.["message_id"], accepted.id);
  database.close();
});

test("retrying after a failed boss thread creation reuses result_ref without reposting the starter message", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  clearBossPost(database);
  seedStoredBrief(database);
  const channel = fakeDiscordChannel();
  let failThread = true;

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    if (failThread && String(input).endsWith("/threads")) {
      failThread = false;

      return Response.json({ code: 50_001, message: "missing access" }, { status: 403 });
    }

    return channel.handle(input, init);
  };

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { status: 403, code: 50_001 });
  assert.equal(channel.posts.length, 1);
  const starterId = channel.posts[0]?.id;
  assert.ok(starterId);

  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:05Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(url, "https://discord.test/brief");
  assert.equal(channel.posts.length, 1, "retry must reuse stored result_ref instead of posting a second starter");
  assert.deepEqual(channel.threads, [starterId]);
  database.close();
});

test("core preparation post claims enforce fencing, protect started posts, and preserve officer guards", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const actor = { member_id: "preparation-automation" };

  const env = prepChannelEnv(d1);
  assert.equal(await runEffect(env, regenerateBrief(env, "raider", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()))), null);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);

  const first = await runEffect(d1, Effect.flatMap(PreparationStore, store => store.claimPost(actor, { key: "preparation:post:brief:1", payload: JSON.stringify({ target: "brief" }), now: "2026-12-10T00:00:00Z", leaseMs: 120_000 })));
  assert.equal(first.claimed, true);

  const second = await runEffect(d1, Effect.flatMap(PreparationStore, store => store.claimPost(actor, { key: "preparation:post:brief:1", payload: JSON.stringify({ target: "brief" }), now: "2026-12-10T00:01:00Z", leaseMs: 120_000 })));
  assert.equal(second.claimed, false);

  const started = await runEffect(d1, Effect.flatMap(PreparationStore, store => store.updatePostState(actor, { id: first.job.id, attempt: 1, fromState: "running", toState: "posting", payload: JSON.stringify({ target: "brief", actor_id: "lead" }), now: "2026-12-10T00:00:01Z" })));
  assert.equal(started?.state, "posting");
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('preparation:post:brief:1', ?, 'attempt', '2026-12-10T00:00:01Z')").run(PREP_CHANNEL);

  const third = await runEffect(d1, Effect.flatMap(PreparationStore, store => store.claimPost(actor, { key: "preparation:post:brief:1", payload: JSON.stringify({ target: "brief" }), now: "2026-12-10T00:05:00Z", leaseMs: 120_000 })));
  assert.equal(third.claimed, true);
  assert.equal(third.job.attempts, 2);
  assert.equal(third.job.payload, JSON.stringify({ target: "brief", actor_id: "lead" }));

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.discardPost(actor, { id: third.job.id, attempt: 2 }))), false);

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.commitBriefPost(actor, { jobId: first.job.id, attempt: 1, raidId: 1, channelId: PREP_CHANNEL, messageId: "500000000000000099", briefUrl: "https://discord.test/stale", docLinksJson: "[]", now: "2026-12-10T00:05:01Z" }))), false);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);

  const commit = { jobId: third.job.id, attempt: 2, raidId: 1, channelId: PREP_CHANNEL, messageId: "500000000000000001", briefUrl: "https://discord.test/ok", docLinksJson: "[]", now: "2026-12-10T00:05:02Z" };
  const withoutBatchDb: D1Database = { prepare: d1.prepare.bind(d1) };
  await assert.rejects(runEffect(withoutBatchDb, Effect.flatMap(PreparationStore, store => store.commitBriefPost(actor, commit))), /D1 batch is required/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);

  database.exec("CREATE TRIGGER stop_completion BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'completion failed'); END");
  await assert.rejects(runEffect(d1, Effect.flatMap(PreparationStore, store => store.commitBriefPost(actor, commit))), /completion failed/u);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);
  database.exec("DROP TRIGGER stop_completion");

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.commitBriefPost(actor, commit))), true);
  assert.equal(database.prepare("SELECT message_id FROM prep_briefs WHERE raid_id = 1").get()?.["message_id"], "500000000000000001");
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(third.job.id)?.["state"], "done");
  database.close();
});

test("recovery completes cleanly without posting when the raid was deleted", async () => {
  const { database, d1 } = openMigratedDatabase();
  const channel = fakeDiscordChannel();

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('preparation:post:brief:999', 'preparation:post:brief:999', 'preparation_post', ?, 'posting', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify({ target: "brief", raid_id: 999, channel_id: PREP_CHANNEL, doc_links: [] }));
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('preparation:post:brief:999', ?, 'attempt', '2026-12-10T00:00:00Z')").run(PREP_CHANNEL);

  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:999") })));
  assert.ok(job);
  const env = prepChannelEnv(d1);

  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(async (input, init) => channel.handle(input, init), createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:999'").get()?.["state"], "done");
  database.close();
});

test("duplicate bot markers, channel mismatch, and unstarted crashed claims stay safe without reposting", async t => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  const marked = withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "";
  channel.append({ content: marked }, BOT_ID);
  channel.append({ content: marked }, BOT_ID);
  const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), FILES: { async get() { return { async text() { return "Plan."; } }; } } };
  const transport: typeof fetch = async (input, init) => channel.handle(input, init);

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "PreparationPostUnconfirmedError" });
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "failed");

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('preparation:post:brief:2', 'preparation:post:brief:2', 'preparation_post', ?, 'running', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify({ target: "brief", raid_id: 2, channel_id: PREP_CHANNEL, doc_links: [] }));
  const unstarted = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:2") })));
  assert.ok(unstarted);
  assert.equal(await runEffect(env, processPreparationJob(unstarted, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:brief:2'").get()?.["n"], 0);

  database.prepare(`
    UPDATE jobs SET state = 'posting', payload = ?, updated_at = '2026-12-10T00:00:00Z'
    WHERE job_key = 'preparation:post:brief:1'
  `).run(JSON.stringify({ target: "brief", raid_id: 1, channel_id: "300000000000000099", doc_links: [] }));
  database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('preparation:post:brief:1', '300000000000000099', 'attempt', '2026-12-10T00:00:00Z')").run();
  const moved = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(moved);
  const unexpected = t.mock.fn(transport);
  assert.equal(await runEffect(env, processPreparationJob(moved, env, withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()))), true);
  assert.equal(unexpected.mock.callCount(), 0, "a queued retry must not read the former prep channel");

  await assert.rejects(runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "PreparationPostUnconfirmedError" });
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "failed");
  database.close();
});

test("approving a prep draft while another officer holds the claim keeps the draft ready and avoids duplicate posts", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('lead-2', 'Officer Two', 'officer', '[\"raid_lead\"]', '2026-09-01T00:00:00Z')").run();
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, created_at, updated_at) VALUES ('d1', 1, 'lead-2', 'ready', 'Draft plan', '{}', '[]', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')").run();
  const channel = fakeDiscordChannel();
  const postStarted = deferred();
  const releasePost = deferred();
  const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), FILES: { async get() { return { async text() { return "Plan."; } }; } } };

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      postStarted.resolve();
      await releasePost.promise;
    }

    return channel.handle(input, init);
  };

  const first = runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  await postStarted.promise;

  const customId = await signCommandId("prep", "approve", "d1", env.FORM_SECRET);

  // SAFETY: handlePrepDraftComponent reads only PreparationEnv fields and optional DISCORD_RAID_LEADERSHIP_CHANNEL_ID.
  const draftEnv = env as Parameters<typeof preparePrepDraftComponent>[1]["env"];

  const response = await runPrepared(env, preparePrepDraftComponent(
    { id: "400000000000000020", type: 3, actorId: "lead-2", token: "t", channelId: null, customId, values: new Map(), selectedValues: [], messageId: "m1" },
    { env: draftEnv, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: "2026-12-10T00:00:05Z" },));

  assert.ok(response);
  const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response.json());
  assert.match(body.data.content, /Couldn't publish the prep brief/u);
  assert.equal(database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'd1'").get()?.["status"], "ready");

  releasePost.resolve();
  assert.ok(await first);
  assert.equal(channel.posts.length, 1);
  database.close();
});

test("issue 4: forward scan detects duplicate bot markers across pages and across 10-page batches", async () => {
  for (const noiseCount of [120, 1_050]) {
    const { database, d1 } = openMigratedDatabase();
    seedPreparation(database);
    const channel = fakeDiscordChannel();
    const head = channel.append({ content: "before" }, BOT_ID);
    const marked = withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "";
    const first = channel.append({ content: marked }, BOT_ID);
    channel.pushNoise(noiseCount);
    channel.append({ content: marked }, BOT_ID);

    seedBriefAttempt(database, head.id);

    const env = prepChannelEnv(d1);
    const transport: typeof fetch = async (input, init) => channel.handle(input, init);
    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
    assert.ok(job);

    if (noiseCount === 120) {
      assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    } else {
      await assert.rejects(runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "JobRetryError" });
      const paused = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
      assert.ok(paused);
      const attempt = database.prepare("SELECT scan_match_id FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1' AND channel_id = ?").get(PREP_CHANNEL);
      assert.equal(attempt?.["scan_match_id"], first.id);
      assert.equal(await runEffect(env, processPreparationJob(paused, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    }

    assert.equal(channel.posts.length, 0, `noise=${noiseCount}`);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0, `noise=${noiseCount}`);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "failed", `noise=${noiseCount}`);
    database.close();
  }
});

test("issue 4: forward scan adopts a unique match followed by 1,050 noise messages after resuming", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  const head = channel.append({ content: "before" }, BOT_ID);
  const accepted = channel.append({ content: withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "" }, BOT_ID);
  channel.pushNoise(1_050);

  seedBriefAttempt(database, head.id);

  const env = prepChannelEnv(d1);
  const transport: typeof fetch = async (input, init) => channel.handle(input, init);
  const firstJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(firstJob);

  await assert.rejects(runEffect(env, processPreparationJob(firstJob, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { name: "JobRetryError" });
  const paused = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(paused);
  const attempt = database.prepare("SELECT scan_match_id FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1' AND channel_id = ?").get(PREP_CHANNEL);
  assert.equal(attempt?.["scan_match_id"], accepted.id);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);

  assert.equal(await runEffect(env, processPreparationJob(paused, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT message_id FROM prep_briefs WHERE raid_id = 1").get()?.["message_id"], accepted.id);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "done");
  database.close();
});

test("issue 4: mid-scan READ_MESSAGE_HISTORY revocation on an exact-100 page boundary fails safely in forward recovery", async () => {
  const { database, d1 } = openMigratedDatabase();
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  const head = channel.append({ content: "before" }, BOT_ID);
  channel.append({ content: withHiddenMarker({ content: "" }, "tiger-team:job:preparation:post:brief:1").content ?? "" }, BOT_ID);
  channel.pushNoise(99);

  seedBriefAttempt(database, head.id);

  const env = prepChannelEnv(d1);

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if (channel.reads.length === 1) channel.setReadable(false);

    return response;
  };

  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(job);
  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs WHERE raid_id = 1").get()?.["n"], 0);
  const failed = database.prepare("SELECT state, error FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
  assert.equal(failed?.["state"], "failed");
  assert.equal(failed?.["error"], "Could not verify READ_MESSAGE_HISTORY permission on the prep channel; operator review required");
  database.close();
});

test("forward recovery stops on stalled pagination, fails at the attempt limit, and rejects invalid payload states", async t => {
  {
    const { database, d1 } = openMigratedDatabase();
    seedPreparation(database);
    const stalledPage = Array.from({ length: 100 }, (_, index) => ({ id: snowflakeAt(200 + index), channel_id: PREP_CHANNEL, author: { id: "9" }, content: "x" }));

    seedBriefAttempt(database, snowflakeAt(500));

    const env = prepChannelEnv(d1);
    let posts = 0;

    const transport: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "GET") return Response.json(stalledPage);
      posts += 1;

      return Response.json({ id: snowflakeAt(999), channel_id: PREP_CHANNEL });
    };

    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
    assert.ok(job);
    assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    assert.equal(posts, 0);
    const failed = database.prepare("SELECT state, error FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
    assert.equal(failed?.["state"], "failed");
    assert.equal(failed?.["error"], "Channel history pagination did not advance; operator review required");
    database.close();
  }

  for (const badPayload of [
    { target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, doc_links: [], actor_id: "lead", approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" } },
    { target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, marker: "tiger-team:prep:brief:1", doc_links: [], attempt_started: true },
    { target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, doc_links: [], scan_before: snowflakeAt(10), pending_message: { content: "x" } },
  ]) {
    const { database, d1 } = openMigratedDatabase();
    seedPreparation(database);

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES ('preparation:post:brief:1', 'preparation:post:brief:1', 'preparation_post', ?, 'created', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(JSON.stringify(badPayload));

    const env = prepChannelEnv(d1);
    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
    assert.ok(job);
    const spy = t.mock.fn<typeof fetch>(async () => Response.json([]));
    assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(spy, createDiscordGlobalLimit()))), true);
    assert.equal(spy.mock.callCount(), 0);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "failed");
    database.close();
  }

  {
    const { database, d1 } = openMigratedDatabase();
    seedPreparation(database);
    const channel = fakeDiscordChannel();
    const head = channel.append({ content: "before" }, BOT_ID);
    channel.pushNoise(1_050);

    seedBriefAttempt(database, head.id, "created", 5);

    const env = prepChannelEnv(d1);
    const transport: typeof fetch = async (input, init) => channel.handle(input, init);
    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
    assert.ok(job);

    assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    const failed = database.prepare("SELECT state, error FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
    assert.equal(failed?.["state"], "failed");
    assert.equal(failed?.["error"], "Preparation post scan reached the attempt limit; operator review required");
    assert.equal(channel.posts.length, 0);
    database.close();
  }
});

test("started payload with approval provenance is accepted and stops with approval error when inactive", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);

  const payload = {
    target: "brief",
    raid_id: 1,
    channel_id: PREP_CHANNEL,
    doc_links: [],
    approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" },
  };

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('preparation:post:brief:1', 'preparation:post:brief:1', 'preparation_post', ?, 'created', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify(payload));
  database.prepare(`
    INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at)
    VALUES ('preparation:post:brief:1', ?, 'attempt', '2026-12-10T00:00:00Z')
  `).run(PREP_CHANNEL);

  const env = prepChannelEnv(d1);
  const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(job);
  const spy = t.mock.fn<typeof fetch>(async () => Response.json([]));

  assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(spy, createDiscordGlobalLimit()))), true);
  assert.equal(spy.mock.callCount(), 0);
  const saved = database.prepare("SELECT state, error, payload FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
  assert.equal(saved?.["state"], "failed");
  assert.match(String(saved?.["error"]), /approval/iu);
  assert.doesNotMatch(String(saved?.["error"]), /invalid/iu);
  assert.deepEqual(JSON.parse(String(saved?.["payload"])), payload);
});

test("standalone preparation posts stop on cancelled raids across queue, maintenance, and interactive recovery", async t => {
  await t.test("saved receipt stops on cancel and reuses starter after uncancel", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    seedStoredBrief(database);
    const channel = fakeDiscordChannel();
    const starter = channel.append({ content: withHiddenMarker({ content: "boss" }, "tiger-team:job:preparation:post:boss:1:Rage Winterchill").content ?? "" }, BOT_ID);
    const id = "preparation:post:boss:1:Rage Winterchill";

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'enqueued', ?, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(
      id,
      id,
      JSON.stringify({ target: "boss", raid_id: 1, boss: "Rage Winterchill", channel_id: PREP_CHANNEL, thread_name: "Prep · Rage Winterchill · Raid", actor_id: "lead" }),
      MAX_JOB_ATTEMPTS - 1,
      `${PREP_CHANNEL}:${starter.id}`,
    );
    database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    const transport: typeof fetch = async (input, init) => channel.handle(input, init);
    const job = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id })));
    assert.ok(job);

    assert.equal(await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    assert.equal(channel.posts.length, 0);
    assert.deepEqual(channel.threads, []);
    assert.equal(channel.reads.length, 0);
    const failed = database.prepare("SELECT state, error, result_ref, finished_at FROM jobs WHERE id = ?").get(id);
    assert.equal(failed?.["state"], "failed");
    assert.match(String(failed?.["error"]), /cancelled/iu);
    assert.equal(failed?.["result_ref"], `${PREP_CHANNEL}:${starter.id}`);
    assert.ok(failed?.["finished_at"]);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads WHERE raid_id = 1").get()?.["n"], 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = ?").get(`prep-post-stopped:${id}:${MAX_JOB_ATTEMPTS}`)?.["n"], 1);

    assert.equal(await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), null);
    assert.deepEqual(channel.threads, []);

    database.prepare("UPDATE raids SET status = 'planned' WHERE id = 1").run();
    const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:06:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(url, "https://discord.test/brief");
    assert.equal(channel.posts.length, 0);
    assert.deepEqual(channel.threads, [starter.id]);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"], "done");
  });

  await t.test("ambiguous starter and unstarted claim stop on cancel", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    const channel = fakeDiscordChannel();
    const head = channel.append({ content: "before" }, BOT_ID);
    channel.append({ content: withHiddenMarker({ content: "boss" }, "tiger-team:job:preparation:post:boss:1:Rage Winterchill").content ?? "" }, BOT_ID);
    const bossId = "preparation:post:boss:1:Rage Winterchill";
    const briefId = "preparation:post:brief:1";

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES
        (?, ?, 'preparation_post', ?, 'posting', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z'),
        (?, ?, 'preparation_post', ?, 'created', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(
      bossId,
      bossId,
      JSON.stringify({ target: "boss", raid_id: 1, boss: "Rage Winterchill", channel_id: PREP_CHANNEL, thread_name: "Prep · Rage Winterchill · Raid" }),
      briefId,
      briefId,
      JSON.stringify({ target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, doc_links: [] }),
    );
    database.prepare(`
      INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at)
      VALUES (?, ?, ?, 'attempt', '2026-12-10T00:00:00Z')
    `).run(bossId, PREP_CHANNEL, head.id);
    database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

    const queued: string[] = [];
    const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), JOBS: { async send({ id }) { queued.push(id); } } };
    const transport: typeof fetch = async (input, init) => channel.handle(input, init);
    const bossJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: bossId })));
    assert.ok(bossJob);

    assert.equal(await runEffect(env, processPreparationJob(bossJob, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
    assert.deepEqual(channel.threads, []);
    assert.equal(channel.reads.length, 0);
    const savedBoss = database.prepare("SELECT state, error FROM jobs WHERE id = ?").get(bossId);
    assert.equal(savedBoss?.["state"], "failed");
    assert.match(String(savedBoss?.["error"]), /cancelled/iu);
    assert.equal(database.prepare("SELECT head_before_post FROM post_once_attempts WHERE job_key = ?").get(bossId)?.["head_before_post"], head.id);

    await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.deepEqual(queued, []);
    assert.equal(channel.posts.length, 0);
    const savedBrief = database.prepare("SELECT state, error FROM jobs WHERE id = ?").get(briefId);
    assert.equal(savedBrief?.["state"], "failed");
    assert.match(String(savedBrief?.["error"]), /cancelled/iu);
  });

  await t.test("mid-flight cancellation blocks thread and unstarted POST", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    seedStoredBrief(database);
    const channel = fakeDiscordChannel();
    let cancelledAfterStarter = false;

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    const transport: typeof fetch = async (input, init) => {
      const response = channel.handle(input, init);

      if (!cancelledAfterStarter && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
        cancelledAfterStarter = true;
        database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
      }

      return response;
    };

    const result = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(result, null);
    assert.equal(channel.posts.length, 1);
    assert.deepEqual(channel.threads, []);
    const starterId = channel.posts[0]?.id;
    assert.ok(starterId);
    const saved = database.prepare("SELECT state, error, result_ref FROM jobs WHERE job_key = 'preparation:post:boss:1:Rage Winterchill'").get();
    assert.equal(saved?.["state"], "failed");
    assert.match(String(saved?.["error"]), /cancelled/iu);
    assert.equal(saved?.["result_ref"], `${PREP_CHANNEL}:${starterId}`);
  });

  await t.test("mid-scan cancellation blocks brief POST", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    const channel = fakeDiscordChannel();
    channel.pushNoise(2);
    let cancelled = false;

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    const transport: typeof fetch = async (input, init) => {
      const response = channel.handle(input, init);

      if (!cancelled && (init?.method ?? "GET") === "GET" && String(input).includes("/messages")) {
        cancelled = true;
        database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
      }

      return response;
    };

    assert.equal(await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), null);
    assert.equal(channel.posts.length, 0);
    const saved = database.prepare("SELECT state, error FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
    assert.equal(saved?.["state"], "failed");
    assert.match(String(saved?.["error"]), /cancelled/iu);
  });

  await t.test("standalone regeneration refuses inactive approval started receipt", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    seedStoredBrief(database);
    const id = "preparation:post:boss:1:Rage Winterchill";
    const starterId = snowflakeAt(5);

    const payload = {
      target: "boss",
      raid_id: 1,
      boss: "Rage Winterchill",
      channel_id: PREP_CHANNEL,
      thread_name: "Prep · Rage Winterchill · Raid",
      approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" },
    };

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'failed', 1, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(id, id, JSON.stringify(payload), `${PREP_CHANNEL}:${starterId}`);

    const channel = fakeDiscordChannel();

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    await assert.rejects(
      runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(async (input, init) => channel.handle(input, init), createDiscordGlobalLimit()))),
      { name: "PreparationPostUnconfirmedError" },
    );
    assert.deepEqual(channel.threads, []);
    assert.equal(channel.posts.length, 0);
    const saved = database.prepare("SELECT state, error, result_ref, payload FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.["state"], "failed");
    assert.match(String(saved?.["error"]), /approval/iu);
    assert.doesNotMatch(String(saved?.["error"]), /invalid/iu);
    assert.equal(saved?.["result_ref"], `${PREP_CHANNEL}:${starterId}`);
    assert.deepEqual(JSON.parse(String(saved?.["payload"])), payload);
  });

  await t.test("standalone posts preserve actor_id across scans and receipts", async () => {
    const ownerSchema = Schema.Struct({ actor_id: Schema.String });

    {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());
      seedPreparation(database);
      clearBossPost(database);
      seedStoredBrief(database);
      const channel = fakeDiscordChannel();
      const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), FILES: { async get() { return { async text() { return "Plan."; } }; } } };

      await assert.rejects(
        runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(async (input, init) => {
          if (String(input).endsWith("/threads")) return Response.json({ message: "upstream error" }, { status: 500 });

          return channel.handle(input, init);
        }, createDiscordGlobalLimit()))),
      );

      const receiptJob = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:boss:1:Rage Winterchill") })));
      assert.ok(receiptJob);
      assert.ok(receiptJob.result_ref);
      assert.equal(Schema.decodeUnknownSync(ownerSchema)(JSON.parse(receiptJob.payload)).actor_id, "lead");
    }

    {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());
      seedPreparation(database);
      const channel = fakeDiscordChannel();
      channel.append({ content: "before" }, BOT_ID);
      const env: WithDb<PreparationEnv> = { ...prepChannelEnv(d1), FILES: { async get() { return { async text() { return "Plan."; } }; } } };

      await assert.rejects(
        runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(async (input, init) => {
          const response = channel.handle(input, init);

          if (init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
            throw new TypeError("socket closed after accept");
          }

          return response;
        }, createDiscordGlobalLimit())),));

      channel.pushNoise(1_050);
      const started = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
      assert.ok(started);
      assert.equal(Schema.decodeUnknownSync(ownerSchema)(JSON.parse(started.payload)).actor_id, "lead");

      await assert.rejects(runEffect(env, processPreparationJob(started, env, withDiscordGlobalLimit(async (input, init) => channel.handle(input, init), createDiscordGlobalLimit()))), { name: "JobRetryError" });
      const pausedForward = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
      assert.ok(pausedForward);
      assert.equal(Schema.decodeUnknownSync(ownerSchema)(JSON.parse(pausedForward.payload)).actor_id, "lead");
      const attempt = database.prepare("SELECT scan_after FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1' AND channel_id = ?").get(PREP_CHANNEL);
      assert.ok(attempt?.["scan_after"]);
    }
  });

  await t.test("revoked standalone officer stops recovery and another active officer can take over", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('officer-2', 'Officer Two', 'officer', '[]', '2026-09-01T00:00:00Z')").run();
    clearBossPost(database);
    seedStoredBrief(database);
    const channel = fakeDiscordChannel();
    const starter = channel.append({ content: withHiddenMarker({ content: "boss" }, "tiger-team:job:preparation:post:boss:1:Rage Winterchill").content ?? "" }, BOT_ID);
    const bossId = "preparation:post:boss:1:Rage Winterchill";

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'posting', 1, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(
      bossId,
      bossId,
      JSON.stringify({ target: "boss", raid_id: 1, boss: "Rage Winterchill", channel_id: PREP_CHANNEL, thread_name: "Prep · Rage Winterchill · Raid", actor_id: "lead" }),
      `${PREP_CHANNEL}:${starter.id}`,
    );

    database.prepare("UPDATE members SET rank = 'raider', duties = '[]' WHERE id = 'lead'").run();
    const queued: string[] = [];

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      JOBS: { async send({ id }) { queued.push(id); } },
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    const transport: typeof fetch = async (input, init) => channel.handle(input, init);
    await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.deepEqual(queued, []);
    assert.deepEqual(channel.threads, []);
    assert.equal(channel.reads.length, 0);
    const stopped = database.prepare("SELECT state, error, result_ref FROM jobs WHERE id = ?").get(bossId);
    assert.equal(stopped?.["state"], "failed");
    assert.match(String(stopped?.["error"]), /officer/iu);
    assert.equal(stopped?.["result_ref"], `${PREP_CHANNEL}:${starter.id}`);

    const url = await runEffect(env, regenerateBrief(env, "officer-2", SAMPLE_RAID, "2026-12-10T00:06:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    assert.equal(url, "https://discord.test/brief");
    assert.equal(channel.posts.length, 0);
    assert.deepEqual(channel.threads, [starter.id]);
    const done = database.prepare("SELECT state, payload FROM jobs WHERE id = ?").get(bossId);
    assert.equal(done?.["state"], "done");
    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ actor_id: Schema.String }))(JSON.parse(String(done?.["payload"]))).actor_id, "officer-2");
  });

  await t.test("standalone regeneration refuses unknown-owner started boss receipt", async () => {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    seedStoredBrief(database);
    const id = "preparation:post:boss:1:Rage Winterchill";
    const starterId = snowflakeAt(5);

    const payload = {
      target: "boss",
      raid_id: 1,
      boss: "Rage Winterchill",
      channel_id: PREP_CHANNEL,
      thread_name: "Prep · Rage Winterchill · Raid",
    };

    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
      VALUES (?, ?, 'preparation_post', ?, 'failed', 1, ?, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    `).run(id, id, JSON.stringify(payload), `${PREP_CHANNEL}:${starterId}`);

    const channel = fakeDiscordChannel();

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan."; } }; } },
    };

    await assert.rejects(
      runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(async (input, init) => channel.handle(input, init), createDiscordGlobalLimit()))),
      { name: "PreparationPostUnconfirmedError" },
    );
    assert.deepEqual(channel.threads, []);
    assert.equal(channel.posts.length, 0);
    const saved = database.prepare("SELECT state, error, result_ref, payload FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.["state"], "failed");
    assert.match(String(saved?.["error"]), /unknown/iu);
    assert.match(String(saved?.["error"]), /owner/iu);
    assert.equal(saved?.["result_ref"], `${PREP_CHANNEL}:${starterId}`);
    assert.deepEqual(JSON.parse(String(saved?.["payload"])), payload);
  });
});

test("a crash after posting and before the attempt row deletes the claim and posts once on the next run", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);
  const channel = fakeDiscordChannel();

  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('preparation:post:brief:1', 'preparation:post:brief:1', 'preparation_post', ?, 'posting', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
  `).run(JSON.stringify({ target: "brief", raid_id: 1, channel_id: PREP_CHANNEL, doc_links: [], actor_id: "lead" }));

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => channel.handle(input, init);
  const crashed = await runEffect(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobIdOf(database, "preparation:post:brief:1") })));
  assert.ok(crashed);

  assert.equal(await runEffect(env, processPreparationJob(crashed, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events").get()?.["n"], 0);

  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(url);
  assert.equal(channel.posts.length, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "done");
});

test("a 429 on the create call deletes the claim and leaves no attempt row", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  let limitFirst = true;

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    if (limitFirst && init?.method === "POST" && String(input).endsWith(`/channels/${PREP_CHANNEL}/messages`)) {
      limitFirst = false;

      return Response.json({ retry_after: 60 }, { status: 429, headers: { "retry-after": "60" } });
    }

    return channel.handle(input, init);
  };

  await assert.rejects(
    runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
    { status: 429 },
  );
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);

  const url = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:01:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.ok(url);
  assert.equal(channel.posts.length, 1);
});

test("authority that is revoked before the attempt row stops the post with no Discord write", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);
  const channel = fakeDiscordChannel();
  channel.pushNoise(2);
  let revoked = false;

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if (!revoked && (init?.method ?? "GET") === "GET" && String(input).includes("/messages")) {
      revoked = true;
      database.prepare("UPDATE members SET rank = 'raider', duties = '[]' WHERE id = 'lead'").run();
    }

    return response;
  };

  assert.equal(await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), null);
  assert.equal(channel.posts.length, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);
  const saved = database.prepare("SELECT state, error FROM jobs WHERE job_key = 'preparation:post:brief:1'").get();
  assert.equal(saved?.["state"], "failed");
  assert.match(String(saved?.["error"]), /officer/iu);
});

test("a stale attempt cannot write an attempt row through the ledger fence", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);
  const channel = fakeDiscordChannel();

  const env: WithDb<PreparationEnv> = {
    ...prepChannelEnv(d1),
    FILES: { async get() { return { async text() { return "Plan details."; } }; } },
  };

  const transport: typeof fetch = async (input, init) => {
    const response = channel.handle(input, init);

    if ((init?.method ?? "GET") === "GET" && String(input).includes("/messages")) {
      database.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE job_key = 'preparation:post:brief:1'").run();
    }

    return response;
  };

  await assert.rejects(
    runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
    { name: "PreparationPostPendingError" },
  );
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1'").get()?.["n"], 0);
  assert.equal(channel.posts.length, 0);
});

test("preparation posts and lost-reply recovery make the expected Discord calls", async t => {
  const track = (channel: ReturnType<typeof fakeDiscordChannel>, calls: string[], onPost?: () => void): typeof fetch => async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(String(input));
    calls.push(`${method} ${url.pathname}${url.search}`);
    const response = channel.handle(input, init);

    if (method === "POST" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}/messages`) onPost?.();

    return response;
  };

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    clearBossPost(database);
    const channel = fakeDiscordChannel([{ id: snowflakeAt(1), channel_id: PREP_CHANNEL, author: { id: "900000000000000001" }, content: "earlier" }]);
    const calls: string[] = [];

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      FILES: { async get() { return { async text() { return "Plan details."; } }; } },
    };

    const posted = await runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00.000Z", withDiscordGlobalLimit(track(channel, calls), createDiscordGlobalLimit())));

    assert.ok(posted);
    assert.deepEqual(calls, [
      `GET /api/v10/channels/${PREP_CHANNEL}/messages?limit=25`,
      `POST /api/v10/channels/${PREP_CHANNEL}/messages`,
      `GET /api/v10/channels/${PREP_CHANNEL}/messages?limit=25`,
      `POST /api/v10/channels/${PREP_CHANNEL}/messages`,
      `POST /api/v10/channels/${PREP_CHANNEL}/messages/${snowflakeAt(3)}/threads`,
    ]);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 1);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_boss_threads").get()?.["n"], 1);
    assert.equal(channel.messages.length, 3);
  }

  {
    const { database, d1 } = openMigratedDatabase();
    t.after(() => database.close());
    seedPreparation(database);
    database.prepare("DELETE FROM prep_boss_threads").run();
    database.prepare("DELETE FROM raid_bosses").run();
    database.prepare("DELETE FROM jobs").run();
    const queued: string[] = [];
    const channel = fakeDiscordChannel([{ id: snowflakeAt(1), channel_id: PREP_CHANNEL, author: { id: "900000000000000001" }, content: "earlier" }]);
    const calls: string[] = [];
    let dropNextPost = true;

    const env: WithDb<PreparationEnv> = {
      ...prepChannelEnv(d1),
      JOBS: { async send({ id }) { queued.push(id); } },
      FILES: { async get() { return { async text() { return "Plan details."; } }; } },
    };

    const transport = track(channel, calls, () => {
      if (dropNextPost) {
        dropNextPost = false;
        throw new TypeError("connection reset after Discord accepted");
      }
    });

    await assert.rejects(
      runEffect(env, regenerateBrief(env, "lead", SAMPLE_RAID, "2026-12-10T00:00:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
      { name: "TypeError" },
    );

    assert.deepEqual(calls.splice(0, calls.length), [
      `GET /api/v10/channels/${PREP_CHANNEL}/messages?limit=25`,
      `POST /api/v10/channels/${PREP_CHANNEL}/messages`,
    ]);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "posting");
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 0);
    assert.equal(channel.messages.length, 2);

    await runEffect(env, runPreparationMaintenance(env, "2026-12-10T00:05:00.000Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
    const jobId = queued[0];
    assert.ok(jobId);
    const job = await runEffect(env, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: jobId })));
    assert.ok(job);

    const recovered = await runEffect(env, processPreparationJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

    assert.equal(recovered, true);
    assert.deepEqual(calls, [
      `GET /api/v10/channels/${PREP_CHANNEL}/messages?limit=100&after=${snowflakeAt(1)}`,
    ]);
    assert.equal(database.prepare("SELECT state FROM jobs WHERE job_key = 'preparation:post:brief:1'").get()?.["state"], "done");
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM prep_briefs").get()?.["n"], 1);
    assert.equal(channel.messages.length, 2);
  }
});

test("a changed duty must be read again, and the same duty keeps its read time", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);

  const assign = (roleText: string, step: string) => runEffect(d1, Effect.flatMap(PreparationStore, store => store.assign({ member_id: "lead" }, {
    raidId: 1, boss: "Rage Winterchill", memberId: "raider", roleText, threadId: "thread-1",
    interactionId: `interaction-${step}`, jobId: `job-${step}`, now: "2026-12-11T02:00:00Z",
  })));

  const readAt = () => database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").get()?.["read_at"];

  assert.equal(await assign("interrupt 1", "a"), "ok");
  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.markReady({ member_id: "raider" }, 1, "Rage Winterchill", "2026-12-11T01:00:00Z"))), "ok");
  assert.equal(await assign(" interrupt 1 ", "b"), "ok");
  assert.equal(readAt(), "2026-12-11T01:00:00Z");
  assert.equal(await assign("dispel the raid", "c"), "ok");
  assert.equal(readAt(), null);
});

test("withdrawing the last assigned player refreshes the boss post with empty duties and sends zero DMs", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();

  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:00:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init));

    return Response.json({ id: "message-1" });
  };

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));

  assert.deepEqual(calls, [
    'PATCH /api/v10/channels/300000000000000001/messages/message-1 Bot test-token application/json {"content":"PREP · Rage Winterchill\\nAssignments\\nNo current assignments.","allowed_mentions":{"parse":[]}}',
  ]);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);
});

test("failed boss assignment refresh stays queued for retry and succeeds on the next maintenance pass", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:00:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  let failFirst = true;
  const patches: string[] = [];

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      patches.push(String(JSON.parse(String(init.body)).content));

      if (failFirst) {
        failFirst = false;

        return new Response("server error", { status: 500 });
      }
    }

    return Response.json({ id: "message-1" });
  };

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(patches.length, 1);
  assert.equal(database.prepare("SELECT attempts FROM preparation_assignment_refreshes WHERE raid_id = 1 AND boss = 'Rage Winterchill'").get()?.["attempts"], 1);

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:10:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(patches.length, 2);
  assert.equal(patches[1], "PREP · Rage Winterchill\nAssignments\nNo current assignments.");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);
});

test("a concurrent eligibility change during boss message PATCH preserves the newer refresh revision", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:00:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  const patches: string[] = [];
  let rejoined = false;

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      patches.push(String(JSON.parse(String(init.body)).content));

      if (!rejoined) {
        rejoined = true;
        database.prepare("UPDATE signups SET state = 'in', updated_at = '2026-12-11T01:05:01Z' WHERE raid_id = 1 AND member_id = 'raider'").run();
      }
    }

    return Response.json({ id: "message-1" });
  };

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(patches.length, 1);
  assert.equal(patches[0], "PREP · Rage Winterchill\nAssignments\nNo current assignments.");
  assert.equal(database.prepare("SELECT revision FROM preparation_assignment_refreshes WHERE raid_id = 1 AND boss = 'Rage Winterchill'").get()?.["revision"], 2);

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:06:00Z", withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(patches.length, 2);
  assert.equal(patches[1], "PREP · Rage Winterchill\nAssignments\n• Main Raider: interrupt 2");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);
});

test("concurrent boss assignment refreshes are serialized by lease so an older PATCH cannot overwrite newer state and empty the queue", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:00:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  const patchStarted = deferred<void>();
  const releaseFirstPatch = deferred<void>();
  const delivered: string[] = [];

  const firstTransport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      const content = String(JSON.parse(String(init.body)).content);

      patchStarted.resolve();
      await releaseFirstPatch.promise;
      delivered.push(content);
    }

    return Response.json({ id: "message-1" });
  };

  const secondPatches: string[] = [];

  const secondTransport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      const content = String(JSON.parse(String(init.body)).content);

      secondPatches.push(content);
      delivered.push(content);
    }

    return Response.json({ id: "message-1" });
  };

  const firstWorker = runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:00Z", withDiscordGlobalLimit(firstTransport, createDiscordGlobalLimit())));

  await patchStarted.promise;
  database.prepare("UPDATE signups SET state = 'in', updated_at = '2026-12-11T01:05:01Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:05Z", withDiscordGlobalLimit(secondTransport, createDiscordGlobalLimit())));
  assert.equal(secondPatches.length, 0);

  releaseFirstPatch.resolve();
  await firstWorker;

  assert.equal(database.prepare("SELECT revision FROM preparation_assignment_refreshes WHERE raid_id = 1 AND boss = 'Rage Winterchill'").get()?.["revision"], 2);

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:10Z", withDiscordGlobalLimit(secondTransport, createDiscordGlobalLimit())));
  assert.equal(secondPatches.length, 1);
  assert.equal(delivered.at(-1), "PREP · Rage Winterchill\nAssignments\n• Main Raider: interrupt 2");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);

  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:06:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();
  database.prepare("UPDATE preparation_assignment_refreshes SET lease_token = 'crashed-worker', lease_until = '2026-12-11T01:08:00Z' WHERE raid_id = 1 AND boss = 'Rage Winterchill'").run();

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:07:00Z", withDiscordGlobalLimit(secondTransport, createDiscordGlobalLimit())));
  assert.equal(secondPatches.length, 1);

  assert.equal(await runEffect(d1, Effect.flatMap(PreparationStore, store => store.completeAssignmentRefresh(1, "Rage Winterchill", 1, "wrong-token"))), false);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 1);

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:08:01Z", withDiscordGlobalLimit(secondTransport, createDiscordGlobalLimit())));
  assert.equal(secondPatches.length, 2);
  assert.equal(delivered.at(-1), "PREP · Rage Winterchill\nAssignments\nNo current assignments.");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);
});

test("stale PATCH completing after lease expiry and takeover re-queues a self-healing refresh", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedStaleRaider(database);
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'interrupt 2', 'thread-1')").run();
  database.prepare("UPDATE signups SET state = 'out', updated_at = '2026-12-11T01:00:00Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  const patchStarted = deferred<void>();
  const releaseFirstPatch = deferred<void>();
  const delivered: string[] = [];

  const slowTransport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      const content = String(JSON.parse(String(init.body)).content);

      patchStarted.resolve();
      await releaseFirstPatch.promise;
      delivered.push(content);
    }

    return Response.json({ id: "message-1" });
  };

  const fastTransport: typeof fetch = async (_input, init) => {
    if (init?.method === "PATCH") {
      delivered.push(String(JSON.parse(String(init.body)).content));
    }

    return Response.json({ id: "message-1" });
  };

  const firstWorker = runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:05:00Z", withDiscordGlobalLimit(slowTransport, createDiscordGlobalLimit())));

  await patchStarted.promise;
  database.prepare("UPDATE signups SET state = 'in', updated_at = '2026-12-11T01:05:01Z' WHERE raid_id = 1 AND member_id = 'raider'").run();

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:07:05Z", withDiscordGlobalLimit(fastTransport, createDiscordGlobalLimit())));
  assert.equal(delivered.at(-1), "PREP · Rage Winterchill\nAssignments\n• Main Raider: interrupt 2");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);

  releaseFirstPatch.resolve();
  await firstWorker;

  assert.equal(delivered.at(-1), "PREP · Rage Winterchill\nAssignments\nNo current assignments.");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 1);

  await runEffect(d1, runPreparationMaintenance(prepChannelEnv(d1), "2026-12-11T01:07:10Z", withDiscordGlobalLimit(fastTransport, createDiscordGlobalLimit())));
  assert.equal(delivered.at(-1), "PREP · Rage Winterchill\nAssignments\n• Main Raider: interrupt 2");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM preparation_assignment_refreshes").get()?.["n"], 0);
});

test("held raid slash commands allow an assigned officer to read and ready a boss while blocking non-officers", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  seedPreparation(database);

  database.prepare("UPDATE raids SET held_until = '2026-12-12T00:00:00Z' WHERE id = 1").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, 'lead', 'in', '2026-12-10T00:00:00Z')").run();
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'lead', 'Lead cooldown calls', 'thread-1')").run();
  database.prepare("INSERT INTO assignments (raid_id, boss, member_id, role_text, thread_id) VALUES (1, 'Rage Winterchill', 'raider', 'Interrupt 2', 'thread-1')").run();

  const env = prepChannelEnv(d1);
  const transport = withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport")), createDiscordGlobalLimit());
  const now = "2026-12-11T01:00:00Z";

  const invoke = async (input: CommandInput): Promise<string> => {
    const response = await runEffect(d1, handlePreparationCommand(input, { env, context: { waitUntil: () => {} }, transport, now }));
    assert.ok(response !== null);

    return Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String }) }))(await response.json()).data.content;
  };

  const raiderBoss = await invoke({
    id: "held-raider-boss",
    actorId: "raider",
    token: "t",
    channelId: "general-channel",
    name: "prep",
    path: ["prep", "boss"],
    values: new Map([["boss", "Rage Winterchill"]]),
    users: {},
  });

  assert.equal(raiderBoss, "No plan posted yet for this boss.");

  const raiderReadyGeneral = await invoke({
    id: "held-raider-ready-general",
    actorId: "raider",
    token: "t",
    channelId: "general-channel",
    name: "ready",
    path: ["raid", "ready"],
    values: new Map([["boss", "Rage Winterchill"]]),
    users: {},
  });

  assert.equal(raiderReadyGeneral, "Pick a boss.");

  const raiderReadyThread = await invoke({
    id: "held-raider-ready-thread",
    actorId: "raider",
    token: "t",
    channelId: "thread-1",
    name: "ready",
    path: ["raid", "ready"],
    values: new Map(),
    users: {},
  });

  assert.equal(raiderReadyThread, "Can't find that boss.");
  assert.equal(database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'raider'").get()?.["read_at"], null);

  const officerBoss = await invoke({
    id: "held-lead-boss",
    actorId: "lead",
    token: "t",
    channelId: "officers-channel",
    name: "prep",
    path: ["prep", "boss"],
    values: new Map([["boss", "Rage Winterchill"]]),
    users: {},
  });

  assert.match(officerBoss, /Boss: Rage Winterchill/u);
  assert.match(officerBoss, /Your assignment: Lead cooldown calls/u);

  const officerReadyByName = await invoke({
    id: "held-lead-ready-name",
    actorId: "lead",
    token: "t",
    channelId: "officers-channel",
    name: "ready",
    path: ["raid", "ready"],
    values: new Map([["boss", "Rage Winterchill"]]),
    users: {},
  });

  assert.equal(officerReadyByName, "Marked Rage Winterchill ready.");
  assert.equal(database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'lead'").get()?.["read_at"], now);

  database.prepare("UPDATE assignments SET read_at = NULL WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'lead'").run();

  const officerReadyInThread = await invoke({
    id: "held-lead-ready-thread",
    actorId: "lead",
    token: "t",
    channelId: "thread-1",
    name: "ready",
    path: ["raid", "ready"],
    values: new Map(),
    users: {},
  });

  assert.equal(officerReadyInThread, "Marked Rage Winterchill ready.");
  assert.equal(database.prepare("SELECT read_at FROM assignments WHERE raid_id = 1 AND boss = 'Rage Winterchill' AND member_id = 'lead'").get()?.["read_at"], now);
});
