import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, withHiddenMarker } from "@tiger/core/discord";
import { SqliteD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { processPreparationJob, regenerateBrief, type PreparationEnv } from "../src/preparation-commands.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { migrate, migrateBefore } from "./core/migrations.ts";
import { run, type WithDb } from "./run-effect.ts";

const decodeObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const PREP_CHANNEL = "300000000000000001";

const BOT_ROLE_ID = "800000000000000001";

const NOW = "2025-12-10T00:00:00.000Z";

const REMOVED_KEYS = [
  "marker",
  "attempt_started",
  "head_before_post",
  "scan_after",
  "scan_before",
  "scan_match",
  "pending_message",
] as const;

test("migration 189 seeds started attempts, removes preparation legacy rows, strips old keys, and preserves runtime behavior", async t => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  t.after(() => { database.close(); });

  const [target, ...later] = migrateBefore(database, "189_preparation_post_once.sql");
  assert.equal(target, "189_preparation_post_once.sql");

  database.prepare(`
    INSERT INTO members (id, display_name, rank, duties, joined_at)
    VALUES ('lead', 'Raid Lead', 'officer', '["raid_lead"]', ?)
  `).run(NOW);

  for (const raidId of [1, 2, 3]) {
    database.prepare(`
      INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title)
      VALUES (?, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, 'planned', ?)
    `).run(raidId, `Raid ${raidId}`);
  }

  database.prepare("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('g1', 'Guide', 'site', 'public', 'g1.md')").run();
  database.prepare(`
    INSERT INTO prep_briefs (raid_id, channel_id, message_id, brief_url, doc_links, created_at, updated_at)
    VALUES (2, ?, '500000000000000009', ?, '[]', ?, ?)
  `).run(PREP_CHANNEL, `https://discord.com/channels/${GUILD_ID}/${PREP_CHANNEL}/500000000000000009`, NOW, NOW);

  const insertJob = database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  interface OldPrepPayload {
    readonly target: "brief" | "boss";
    readonly raid_id: number;
    readonly boss?: string;
    readonly thread_name?: string;
    readonly doc_links?: readonly string[];
    readonly actor_id?: string;
    readonly approval?: { readonly draft_id: string; readonly revision: number; readonly attempt: number; readonly approved_by: string };
    readonly attempt_started?: boolean;
    readonly head_before_post?: string | null;
    readonly scan_after?: string;
    readonly scan_before?: string;
    readonly scan_match?: string;
    readonly pending_message?: { readonly content: string };
  }

  const seedRawJob = (id: string, state: string, raw: string, extra?: { readonly attempts?: number; readonly resultRef?: string; readonly kind?: string }) => {
    insertJob.run(id, id, extra?.kind ?? "preparation_post", raw, state, extra?.attempts ?? 1, extra?.resultRef ?? null, NOW, NOW);
  };

  const seedPrepJob = (id: string, state: string, payload: OldPrepPayload, extra?: { readonly attempts?: number; readonly resultRef?: string }) => {
    seedRawJob(id, state, JSON.stringify({ channel_id: PREP_CHANNEL, marker: id.replace("preparation:post:", "tiger-team:prep:"), attempt_started: true, ...payload }), extra);
  };

  const brief = (raidId: number, extra: Partial<OldPrepPayload> = {}): OldPrepPayload => ({ target: "brief", raid_id: raidId, doc_links: [], actor_id: "lead", ...extra });
  const boss = (raidId: number, name: string, extra: Partial<OldPrepPayload> = {}): OldPrepPayload => ({ target: "boss", raid_id: raidId, boss: name, thread_name: `Prep · ${name}`, ...extra });

  seedPrepJob("preparation:post:brief:1", "posting", brief(1, { doc_links: ["https://example.test/g"], head_before_post: "500000000000000001" }), { attempts: 2 });
  seedPrepJob("preparation:post:boss:1:Boss One", "failed", boss(1, "Boss One", { head_before_post: null, scan_after: "500000000000000101", scan_match: "500000000000000050", approval: { draft_id: "d1", revision: 1, attempt: 1, approved_by: "lead" } }));
  seedPrepJob("preparation:post:brief:2", "done", brief(2, { head_before_post: "500000000000000001" }), { resultRef: `${PREP_CHANNEL}:500000000000000009` });
  seedPrepJob("preparation:post:brief:3", "created", brief(3, { attempt_started: false, head_before_post: "500000000000000001", scan_before: "500000000000000001", pending_message: { content: "Deferred brief" } }));
  seedPrepJob("preparation:post:boss:2:Boss Two", "posting", boss(2, "Boss Two", { actor_id: "lead" }), { resultRef: `${PREP_CHANNEL}:500000000000000010` });
  seedRawJob("raid-command:other:1", "posting", JSON.stringify({ attempt_started: true, marker: "keep-me" }), { kind: "raid_command_post" });
  seedRawJob("preparation:post:brief:4", "created", "not-valid-json");

  database.prepare(`
    INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at)
    VALUES ('preparation:post:brief:3', '*', 'legacy', ?),
           ('raid-command:other:1', '*', 'legacy', ?)
  `).run(NOW, NOW);

  migrate(database, [target, target, ...later]);

  const readAttempt = (key: string) => {
    const row = database.prepare("SELECT channel_id, head_before_post, scan_after, scan_match_id, origin FROM post_once_attempts WHERE job_key = ?").get(key);

    return row ? { ...row } : null;
  };

  assert.deepEqual(readAttempt("preparation:post:brief:1"), {
    channel_id: PREP_CHANNEL,
    head_before_post: "500000000000000001",
    scan_after: null,
    scan_match_id: null,
    origin: "attempt",
  });

  assert.deepEqual(readAttempt("preparation:post:boss:1:Boss One"), {
    channel_id: PREP_CHANNEL,
    head_before_post: null,
    scan_after: "500000000000000101",
    scan_match_id: "500000000000000050",
    origin: "attempt",
  });

  for (const unseeded of [
    "preparation:post:brief:2",
    "preparation:post:brief:3",
    "preparation:post:boss:2:Boss Two",
    "preparation:post:brief:4",
  ]) {
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = ?").get(unseeded)?.["n"], 0, unseeded);
  }

  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'raid-command:other:1' AND origin = 'legacy'").get()?.["n"], 1);

  const readPayload = (id: string) => String(database.prepare("SELECT payload FROM jobs WHERE id = ?").get(id)?.["payload"]);

  for (const id of [
    "preparation:post:brief:1",
    "preparation:post:boss:1:Boss One",
    "preparation:post:brief:2",
    "preparation:post:brief:3",
    "preparation:post:boss:2:Boss Two",
  ]) {
    const parsed = decodeObject(JSON.parse(readPayload(id)));

    for (const key of REMOVED_KEYS) {
      assert.equal(key in parsed, false, `${id} must drop ${key}`);
    }
  }

  assert.deepEqual(JSON.parse(readPayload("preparation:post:brief:1")), {
    target: "brief",
    raid_id: 1,
    channel_id: PREP_CHANNEL,
    doc_links: ["https://example.test/g"],
    actor_id: "lead",
  });

  assert.deepEqual(JSON.parse(readPayload("raid-command:other:1")), { attempt_started: true, marker: "keep-me" });
  assert.equal(readPayload("preparation:post:brief:4"), "not-valid-json");

  const fresh = openMigratedDatabase();
  t.after(() => { fresh.database.close(); });
  assert.equal(fresh.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts").get()?.["n"], 0);

  const d1 = new SqliteD1(database);
  const calls: Array<{ readonly method: string; readonly pathname: string }> = [];
  const oldMarked = withHiddenMarker({ content: "Old brief" }, "tiger-team:prep:brief:1").content ?? "";

  const transport: typeof fetch = async (input, init) => {
    const rawUrl = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(rawUrl);
    calls.push({ method, pathname: url.pathname });

    if (method === "GET" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}/messages`) {
      return Response.json([
        { id: "500000000000000002", channel_id: PREP_CHANNEL, author: { id: APP_ID }, content: oldMarked },
      ]);
    }

    if (method === "GET" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}`) {
      return Response.json({ id: PREP_CHANNEL, guild_id: GUILD_ID, type: 0, parent_id: null, permission_overwrites: [] });
    }

    if (method === "GET" && url.pathname === `/api/v10/guilds/${GUILD_ID}/members/${APP_ID}`) {
      return Response.json({ roles: [BOT_ROLE_ID] });
    }

    if (method === "GET" && url.pathname === `/api/v10/guilds/${GUILD_ID}/roles`) {
      return Response.json([
        { id: GUILD_ID, permissions: "0" },
        { id: BOT_ROLE_ID, permissions: String((1n << 10n) | (1n << 16n)) },
      ]);
    }

    if (method === "PATCH" && url.pathname === `/api/v10/channels/${PREP_CHANNEL}/messages/500000000000000009`) {
      return Response.json({ id: "500000000000000009", channel_id: PREP_CHANNEL });
    }

    return new Response("unexpected", { status: 404 });
  };

  const env: WithDb<PreparationEnv> = {
    DB: d1,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } },
    FILES: { async get() { return { async text() { return "Guide text."; } }; } },
    JOBS: { async send() { return undefined; } },
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_BOT_TOKEN: "test-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_PREP_CHANNEL_ID: PREP_CHANNEL,
    FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "local",
  };

  const limited = () => withDiscordGlobalLimit(transport, createDiscordGlobalLimit());

  const startedJob = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: "preparation:post:brief:1" })));
  assert.ok(startedJob);
  assert.equal(await run(env, processPreparationJob(startedJob, env, limited())), true);
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
  const failedRow = database.prepare("SELECT state, error FROM jobs WHERE id = 'preparation:post:brief:1'").get();
  assert.equal(failedRow?.["state"], "failed");
  assert.match(String(failedRow?.["error"] ?? ""), /could not be confirmed/u);
  assert.equal(
    database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'preparation:post:brief:1' AND origin = 'attempt'").get()?.["n"],
    1,
  );

  await assert.rejects(
    run(env, regenerateBrief(env, "lead", { id: 1, instance: "Hyjal Summit", title: "Raid 1", starts_at: "2026-12-13T02:00:00.000Z" }, "2026-12-10T00:00:00.000Z", limited())),
    { name: "PreparationPostUnconfirmedError" },
  );
  assert.equal(calls.filter(call => call.method === "POST").length, 0);

  const briefUrl = await run(
    env,
    regenerateBrief(
      env,
      "lead",
      { id: 2, instance: "Hyjal Summit", title: "Raid 2", starts_at: "2026-12-13T02:00:00.000Z" },
      "2026-12-10T00:00:00.000Z",
      limited(),
      { body: "Updated brief", bossPlans: {} },
    ),
  );

  assert.equal(briefUrl, `https://discord.com/channels/${GUILD_ID}/${PREP_CHANNEL}/500000000000000009`);
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
  assert.equal(calls.filter(call => call.method === "PATCH").length, 1);

  const callsBeforeUnstarted = calls.length;
  const unstartedJob = await run(d1, Effect.flatMap(JobsStore, store => store.get({ member_id: "preparation-automation" }, { id: "preparation:post:brief:3" })));
  assert.ok(unstartedJob);
  assert.equal(await run(env, processPreparationJob(unstartedJob, env, limited())), true);
  assert.equal(calls.length, callsBeforeUnstarted);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'preparation:post:brief:3'").get()?.["n"], 0);
});
