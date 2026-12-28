import assert from "node:assert/strict";
import { effectTransport, type FakeMessageTransport } from "./fake-message-transport.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { GearStore, gearDeliveryPostOnceFence } from "../src/stores/gear-store.ts";
import { JobsStore, type Actor, type ClaimJobInput, type CreateJobInput, type JobAttemptInput, type JobUpdateInput } from "../src/stores/jobs-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, postOnce, PostOnceError, withHiddenMarker, DISCORD_POST_MARKER_PREFIX, type DiscordMessage } from "@tiger/core/discord";
import { POST_ONCE_MAX_RECOVERY_PAGES, POST_ONCE_PAGE_SIZE } from "@tiger/core/lifecycle/post-once";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { runChangelog } from "../src/changelog.ts";
import { run as runTestEffect, runPure } from "./run-effect.ts";
import * as Schema from "effect/Schema";
import type { PostOnceLedger, PostOnceInput } from "@tiger/core/discord";
import type { BotOperation } from "../src/operation-layer.ts";
import { discordMessages, jobLedger, postOnceLedger, standalonePostOnceLedger } from "../src/discord-rest.ts";
import { decodeEventInput, roleOptions } from "../src/events-domain.ts";
import { EventStore } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";

const jobsPort = (db: D1Database) => ({
  create: (actor: Actor, input: CreateJobInput) => runTestEffect(db, Effect.flatMap(JobsStore, store => store.create(actor, input))),
  markEnqueued: (actor: Actor, input: JobUpdateInput) => runTestEffect(db, Effect.flatMap(JobsStore, store => store.markEnqueued(actor, input))),
  claim: (actor: Actor, input: ClaimJobInput) => runTestEffect(db, Effect.flatMap(JobsStore, store => store.claim(actor, input))),
  startPosting: (actor: Actor, input: JobAttemptInput) => runTestEffect(db, Effect.flatMap(JobsStore, store => store.startPosting(actor, input))),
});

const TEST_ENV = {
  DISCORD_BOT_TOKEN: "synthetic",
  DISCORD_APPLICATION_ID: "100000000000000001",
  DISCORD_GUILD_ID: "200000000000000001",
} as const;

const poster = (d1: D1Database) => <A>(program: Effect.Effect<A, Error, BotOperation>): Promise<A> =>
  runTestEffect(d1, Effect.mapError(program, cause => new D1Failed({ operation: "test.post", cause })));

test("message recovery checks the text, author, and footer before it looks for a marker", async () => {
  for (const fields of [{ content: 42 }, { author: { id: 7 } }, { embeds: [{ footer: { text: false } }] }]) {
    const transport = async () => Response.json([{ id: "message", ...fields }]);
    const messages = discordMessages(TEST_ENV, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));

    await assert.rejects(runPure(messages.listMessages("channel", 25)), Schema.isSchemaError);
  }
});

test("discordMessages passes cursor options, clamps limit to 100, and preserves author ID", async () => {
  const urls: string[] = [];

  const transport: typeof fetch = async input => {
    urls.push(String(input));

    return Response.json([{ id: "700000000000000001", channel_id: "300000000000000001", author: { id: "100000000000000001", bot: true }, content: "hi" }]);
  };

  const messages = discordMessages(TEST_ENV, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  const page = await runPure(messages.listMessages("300000000000000001", 250, { after: "700000000000000000" }));

  assert.deepEqual(urls, ["https://discord.com/api/v10/channels/300000000000000001/messages?limit=100&after=700000000000000000"]);
  assert.equal(page[0]?.author?.id, "100000000000000001");
  assert.equal(page[0]?.channel_id, "300000000000000001");
});

test("jobLedger fences post-once attempt writes to the active posting attempt", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const jobs = jobsPort(d1);
  const actor = { member_id: "member-1" };
  const now = "2026-12-16T00:00:00Z";
  const post = poster(d1);

  await jobs.create(actor, { id: "job-fence", job_key: "key-fence", kind: "raid_command_post", payload: "{}", now });
  await jobs.markEnqueued(actor, { id: "job-fence", now });
  await jobs.claim(actor, { id: "job-fence", now });
  await jobs.startPosting(actor, { id: "job-fence", attempt: 1, now });

  const stale = jobLedger(actor, "job-fence", 0, () => now, "Fenced");
  await assert.rejects(post(stale.beginAttempt("key-fence", "c1", null)), /Fenced/u);

  const active = jobLedger(actor, "job-fence", 1, () => now, "Fenced");
  await post(active.beginAttempt("key-fence", "c1", "100"));
  assert.deepEqual(await post(active.readAttempt("key-fence", "c1")), { headBeforePost: "100", scanAfter: null, scanMatchId: null });
  await assert.rejects(post(active.beginAttempt("key-fence", "c1", "100")), /Fenced/u);

  await post(active.updateAttempt("key-fence", "c1", { scanAfter: "200", scanMatchId: "150" }));
  assert.deepEqual(await post(active.readAttempt("key-fence", "c1")), { headBeforePost: "100", scanAfter: "200", scanMatchId: "150" });
  await assert.rejects(post(stale.updateAttempt("key-fence", "c1", { scanAfter: "300", scanMatchId: null })), /Fenced/u);

  await post(stale.clearAttempt("key-fence", "c1"));
  assert.notEqual(await post(active.readAttempt("key-fence", "c1")), null, "stale caller cannot clear active attempt");
  await post(active.clearAttempt("key-fence", "c1"));
  assert.equal(await post(active.readAttempt("key-fence", "c1")), null);
});

test("standalonePostOnceLedger persists receipts and rejects duplicate attempt starts", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const post = poster(d1);
  const ledger = standalonePostOnceLedger(() => "2026-12-16T00:00:00Z");

  assert.equal(await post(ledger.readResultRef("raid-review-reminder:1")), null);
  await post(ledger.beginAttempt("raid-review-reminder:1", "c1", "50"));
  await assert.rejects(post(ledger.beginAttempt("raid-review-reminder:1", "c1", "50")), error => error instanceof PostOnceError && error.reason === "unconfirmed");

  await post(ledger.setResultRef("raid-review-reminder:1", "c1:51"));
  await post(ledger.setResultRef("raid-review-reminder:1", "c1:99"));
  assert.equal(await post(ledger.readResultRef("raid-review-reminder:1")), "c1:51", "first committed receipt stays stable");
});

test("standalonePostOnceLedger, jobLedger, and EventStore prevent duplicate sends when caller B finishes during caller A's stale read", async t => {
  const botUserId = "100000000000000001";
  const now = "2026-12-16T00:00:00Z";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  function makeChannel() {
    const messages: DiscordMessage[] = [];
    let seq = 700_000_000_000_000_000n;
    let creates = 0;

    const transport: FakeMessageTransport = {
      async listMessages(_channelId, limit) {
        return [...messages].reverse().slice(0, limit);
      },
      async createMessage(channelId, payload) {
        creates += 1;
        seq += 1n;
        const message: DiscordMessage = { id: String(seq), channel_id: channelId, author: { id: botUserId }, content: payload.content, embeds: payload.embeds };
        messages.push(message);

        return message;
      },
      verifyHistoryReadable: async () => true,
    };

    return { transport, getCreates: () => creates };
  }

  const post = poster(d1);

  async function race(input: PostOnceInput, ledger: PostOnceLedger<Error, BotOperation>) {
    const channel = makeChannel();
    let winner = "";

    const stale: FakeMessageTransport = {
      ...channel.transport,
      async listMessages(channelId, limit, options) {
        const old = await channel.transport.listMessages(channelId, limit, options);
        winner = await post(postOnce(input, { ledger, transport: effectTransport(channel.transport), botUserId }));

        return old;
      },
    };

    const late = await post(postOnce(input, { ledger, transport: effectTransport(stale), botUserId }));
    assert.equal(channel.getCreates(), 1);
    assert.equal(late, winner);

    return winner;
  }

  const standalone = standalonePostOnceLedger(() => now);
  const standaloneInput = { jobId: "job-1", jobKey: "raid-card:2026-12-13:19:45", channelId: "channel-1", message: { content: "hi" } } as const;
  const standaloneWinner = await race(standaloneInput, standalone);
  assert.equal(await post(standalone.readResultRef(standaloneInput.jobId)), standaloneWinner);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = ?").get(standaloneInput.jobKey)?.["n"], 0);

  const jobs = jobsPort(d1);
  const actor = { member_id: "member-1" };
  await jobs.create(actor, { id: "job-race", job_key: "key-race", kind: "raid_command_post", payload: "{}", now });
  await jobs.markEnqueued(actor, { id: "job-race", now });
  await jobs.claim(actor, { id: "job-race", now });
  await jobs.startPosting(actor, { id: "job-race", attempt: 1, now });
  const fenced = jobLedger(actor, "job-race", 1, () => now);
  const jobInput = { jobId: "job-race", jobKey: "key-race", channelId: "channel-1", message: { content: "hi" } } as const;
  const jobWinner = await race(jobInput, fenced);
  assert.equal(await post(fenced.readResultRef("job-race")), jobWinner);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = ?").get("key-race")?.["n"], 0);

  const store = new EventStore(sqliteEventSql());
  const eventInput = { jobId: "event:e1:note", jobKey: "event:e1:note", channelId: "channel-1", message: { content: "hi" } } as const;

  const eventLedger: PostOnceLedger = {
    readResultRef: id => Effect.sync(() => store.postRef(id)),
    setResultRef: (id, value) => Effect.sync(() => { store.savePostRef(id, value); }),
    readAttempt: (key, channelId) => Effect.sync(() => store.postAttempt(key, channelId)),
    beginAttempt: (key, channelId, head) => Effect.suspend(() =>
      store.beginPostAttempt(key, channelId, head) ? Effect.void : Effect.fail(new PostOnceError("unconfirmed", "already recorded"))),
    updateAttempt: (key, channelId, progress) => Effect.suspend(() =>
      store.updatePostAttempt(key, channelId, progress) ? Effect.void : Effect.fail(new PostOnceError("unconfirmed", "missing"))),
    clearAttempt: (key, channelId) => Effect.sync(() => { store.clearPostAttempt(key, channelId); }),
  };

  const eventWinner = await race(eventInput, eventLedger);
  assert.equal(store.postRef("event:e1:note"), eventWinner);
  assert.equal(store.postAttempt("event:e1:note", "channel-1"), null);
});

test("discordMessages rejects an empty trailing page after a full-page match when READ_MESSAGE_HISTORY is revoked", async t => {
  const botUserId = "100000000000000001";
  const channelId = "300000000000000001";
  const now = "2026-12-16T00:00:00Z";
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());

  const post = poster(d1);
  const ledger = standalonePostOnceLedger(() => now);
  const input = { jobId: "perm-check-1", jobKey: "perm-check-1", channelId, message: { content: "hello" } } as const;
  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);
  await post(ledger.beginAttempt(input.jobKey, channelId, "700000000000000000"));

  let pageCalls = 0;
  let permissionChecks = 0;

  const transport: typeof fetch = async inputUrl => {
    const url = new URL(String(inputUrl));
    const path = url.pathname.replace("/api/v10", "");

    if (path === `/channels/${channelId}/messages`) {
      pageCalls += 1;

      if (pageCalls === 1) {
        return Response.json([
          { id: "700000000000000001", channel_id: channelId, author: { id: botUserId }, content: marked.content },
          ...Array.from({ length: POST_ONCE_PAGE_SIZE - 1 }, (_, index) => ({
            id: String(700_000_000_000_000_002n + BigInt(index)),
            channel_id: channelId,
            author: { id: "200000000000000002" },
            content: "noise",
          })),
        ]);
      }

      return Response.json([]);
    }

    permissionChecks += 1;

    if (path === `/channels/${channelId}`) {
      return Response.json({ id: channelId, guild_id: "200000000000000001", type: 0, permission_overwrites: [] });
    }

    if (path === "/guilds/200000000000000001/roles") {
      return Response.json([{ id: "200000000000000001", permissions: String(1n << 10n) }]);
    }

    if (path === `/guilds/200000000000000001/members/${botUserId}`) {
      return Response.json({ user: { id: botUserId }, roles: [] });
    }

    return new Response("{}", { status: 404 });
  };

  await assert.rejects(
    post(postOnce(input, {
      ledger,
      transport: discordMessages(TEST_ENV, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())),
      botUserId,
    })),
    error => error instanceof PostOnceError && error.reason === "unreadable",
  );
  assert.ok(permissionChecks > 0, "permission verification endpoint was queried");
  assert.equal(await post(ledger.readResultRef(input.jobId)), null, "match must not be accepted without readable history");
});

test("discordMessages verifies guild permissions, threads, private threads, DMs, and propagates transient errors", async () => {
  const botId = TEST_ENV.DISCORD_APPLICATION_ID;
  const guildId = TEST_ENV.DISCORD_GUILD_ID;
  const view = 1n << 10n;
  const history = 1n << 16n;
  const manageThreads = 1n << 34n;

  const check = (handler: (path: string) => Response, channelId: string) =>
    runPure(discordMessages(TEST_ENV, withDiscordGlobalLimit(async url => handler(new URL(String(url)).pathname.replace("/api/v10", "")), createDiscordGlobalLimit())).verifyHistoryReadable(channelId));

  function guildAccess(path: string, extra = 0n) {
    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: guildId, permissions: String(view | history | extra) }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [] });

    return new Response("{}", { status: 404 });
  }

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") return Response.json({ id: "300000000000000001", guild_id: guildId, type: 0, permission_overwrites: [] });

    return guildAccess(path);
  }, "300000000000000001"), true);

  assert.equal(await check(path => {
    if (path === "/channels/500000000000000001") return Response.json({ id: "500000000000000001", type: 1 });

    throw new Error(`unexpected ${path}`);
  }, "500000000000000001"), true);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000011") return Response.json({ id: "300000000000000011", guild_id: guildId, type: 11, parent_id: "300000000000000010" });

    if (path === "/channels/300000000000000010") return Response.json({ id: "300000000000000010", guild_id: guildId, type: 15, permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: String(history) }] });

    return guildAccess(path);
  }, "300000000000000011"), false);

  for (const extra of [0n, manageThreads]) {
    assert.equal(await check(path => {
      if (path === "/channels/300000000000000012") return Response.json({ id: "300000000000000012", guild_id: guildId, type: 12, parent_id: "300000000000000010" });

      if (path === "/channels/300000000000000010") return Response.json({ id: "300000000000000010", guild_id: guildId, type: 0, permission_overwrites: [] });

      return guildAccess(path, extra);
    }, "300000000000000012"), extra === manageThreads);
  }

  assert.equal(await check(() => new Response("{}", { status: 403 }), "300000000000000001"), false);
  assert.equal(await check(() => new Response("{}", { status: 404 }), "300000000000000001"), false);
  await assert.rejects(check(() => new Response("{}", { status: 500 }), "300000000000000001"));
  await assert.rejects(check(() => new Response("{}", { status: 503 }), "300000000000000001"));

  const botRoleId = "800000000000000001";

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") return Response.json({ id: "300000000000000001", guild_id: guildId, type: 0, permission_overwrites: [] });

    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: guildId, permissions: "0" }, { id: botRoleId, permissions: "8" }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [botRoleId] });

    return new Response("{}", { status: 404 });
  }, "300000000000000001"), true);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") {
      return Response.json({
        id: "300000000000000001",
        guild_id: guildId,
        type: 0,
        permission_overwrites: [
          { id: guildId, type: 0, allow: "0", deny: String(history) },
          { id: botRoleId, type: 0, allow: String(history), deny: "0" },
        ],
      });
    }

    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: guildId, permissions: "0" }, { id: botRoleId, permissions: String(view) }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [botRoleId] });

    return new Response("{}", { status: 404 });
  }, "300000000000000001"), true);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") {
      return Response.json({
        id: "300000000000000001",
        guild_id: guildId,
        type: 0,
        permission_overwrites: [{ id: botId, type: 1, allow: "0", deny: String(history) }],
      });
    }

    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: guildId, permissions: "0" }, { id: botRoleId, permissions: String(view | history) }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [botRoleId] });

    return new Response("{}", { status: 404 });
  }, "300000000000000001"), false);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") return Response.json({ id: "300000000000000001", guild_id: guildId, type: 0, permission_overwrites: [] });

    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: botRoleId, permissions: String(view | history) }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [botRoleId] });

    return new Response("{}", { status: 404 });
  }, "300000000000000001"), false);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000001") return Response.json({ id: "300000000000000001", guild_id: "999999999999999999", type: 0, permission_overwrites: [] });

    return guildAccess(path);
  }, "300000000000000001"), false);

  assert.equal(await check(path => {
    if (path === "/channels/300000000000000011") return Response.json({ id: "300000000000000011", guild_id: guildId, type: 11, parent_id: "300000000000000010" });

    if (path === "/channels/300000000000000010") return Response.json({ id: "300000000000000010", guild_id: guildId, type: 0, permission_overwrites: [{ id: botRoleId, type: 0, allow: String(history), deny: "0" }] });

    if (path === `/guilds/${guildId}/roles`) return Response.json([{ id: guildId, permissions: "0" }, { id: botRoleId, permissions: String(view) }]);

    if (path === `/guilds/${guildId}/members/${botId}`) return Response.json({ user: { id: botId }, roles: [botRoleId] });

    return new Response("{}", { status: 404 });
  }, "300000000000000011"), true);
});

test("upgraded pre-169 jobs and changelog recover buried posts without duplicating and materialize wildcard progress", async t => {
  const dir = fileURLToPath(new URL("../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(dir).filter(file => file.endsWith(".sql")).sort();
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());

  for (const file of files) {
    if (file === "169_post_once_attempts.sql") {
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)")
        .run("job-legacy", "key-legacy", "raid_command_post", "{}", "posting", 1, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)")
        .run("job-absent", "key-absent", "raid_command_post", "{}", "created", 1, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)")
        .run("job-paged", "key-paged", "raid_command_post", "{}", "posting", 1, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('bot_changelog_run', ?, '2026-12-16T12:00:00Z', 'maintenance')")
        .run(JSON.stringify({ run: "2026-12-16T12:00:00Z", until: "2026-12-16T12:04:00Z" }));
    }

    database.exec(readFileSync(join(dir, file), "utf8"));
  }

  const d1 = new SqliteD1(database);
  const post = poster(d1);
  const actor = { member_id: "member-1" };
  const now = "2026-12-16T12:10:00Z";
  const channelId = "300000000000000001";
  const botId = TEST_ENV.DISCORD_APPLICATION_ID;

  const markedLegacy = withHiddenMarker({ content: "hi" }, `${DISCORD_POST_MARKER_PREFIX}key-legacy`);

  const messages: DiscordMessage[] = [
    { id: "700000000000000001", channel_id: channelId, author: { id: botId }, content: markedLegacy.content },
    ...Array.from({ length: 30 }, (_, index) => ({ id: String(700_000_000_000_000_002n + BigInt(index)), channel_id: channelId, author: { id: "200000000000000002" }, content: "noise" })),
  ];

  let creates = 0;

  const makeTransport = (list: readonly DiscordMessage[]): FakeMessageTransport => ({
    listMessages: async (_id, limit, options) => {
      if (options?.after !== undefined) {
        const floor = BigInt(options.after);

        return list.filter(item => BigInt(item.id) > floor).slice(0, limit).reverse();
      }

      return [...list].reverse().slice(0, limit);
    },
    createMessage: async () => {
      creates += 1;

      return { id: "799999999999999999" };
    },
    verifyHistoryReadable: async () => true,
  });

  const recovered = await post(postOnce(
    { jobId: "job-legacy", jobKey: "key-legacy", channelId, message: { content: "hi" } },
    { ledger: jobLedger(actor, "job-legacy", 1, () => now), transport: effectTransport(makeTransport(messages)), botUserId: botId },
  ));

  assert.equal(recovered, `${channelId}:700000000000000001`);
  assert.equal(creates, 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'key-legacy'").get()?.["n"], 0);

  await assert.rejects(
    post(postOnce(
      { jobId: "job-absent", jobKey: "key-absent", channelId, message: { content: "hi" } },
      { ledger: jobLedger(actor, "job-absent", 1, () => now), transport: effectTransport(makeTransport(messages)), botUserId: botId },
    )),
    error => error instanceof PostOnceError && error.reason === "legacy_unconfirmed",
  );
  assert.equal(creates, 0);

  const markedPaged = withHiddenMarker({ content: "paged" }, `${DISCORD_POST_MARKER_PREFIX}key-paged`);

  const deepMessages: DiscordMessage[] = [
    { id: "700000000000000001", channel_id: channelId, author: { id: botId }, content: markedPaged.content },
    ...Array.from({ length: POST_ONCE_MAX_RECOVERY_PAGES * POST_ONCE_PAGE_SIZE + 5 }, (_, index) => ({
      id: String(700_000_000_000_000_002n + BigInt(index)),
      channel_id: channelId,
      author: { id: "200000000000000002" },
      content: "noise",
    })),
  ];

  await assert.rejects(
    post(postOnce(
      { jobId: "job-paged", jobKey: "key-paged", channelId, message: { content: "paged" } },
      { ledger: jobLedger(actor, "job-paged", 1, () => now), transport: effectTransport(makeTransport(deepMessages)), botUserId: botId },
    )),
    error => error instanceof PostOnceError && error.reason === "incomplete",
  );
  const materialized = await post(jobLedger(actor, "job-paged", 1, () => now).readAttempt("key-paged", channelId));
  assert.equal(materialized?.origin, "legacy");
  assert.equal(materialized?.scanMatchId, "700000000000000001");
  assert.ok(materialized?.scanAfter !== null);

  assert.equal(database.prepare("SELECT 1 FROM settings WHERE key = 'post_once_legacy_cutoff:changelog'").get(), undefined);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key LIKE 'changelog:%'").get()?.["n"], 0);
  assert.ok(database.prepare("SELECT 1 FROM settings WHERE key = 'bot_changelog_run'").get());

  const changelogChannel = "300000000000000009";
  const oldMarker = withHiddenMarker({ content: "old" }, `${DISCORD_POST_MARKER_PREFIX}changelog:1.0.0`);

  const changelogMessages: DiscordMessage[] = [
    { id: "700000000000000001", channel_id: changelogChannel, author: { id: botId }, content: oldMarker.content },
    ...Array.from({ length: 30 }, (_, index) => ({ id: String(700_000_000_000_000_002n + BigInt(index)), channel_id: changelogChannel, author: { id: "200000000000000002" }, content: "noise" })),
  ];

  const postedChangelog: string[] = [];

  const changelogTransport: typeof fetch = async (inputUrl, init) => {
    const url = new URL(String(inputUrl));
    const path = url.pathname.replace("/api/v10", "");

    if ((init?.method ?? "GET") === "GET" && path === `/channels/${changelogChannel}/messages`) {
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "25");
      const list = after === null ? [...changelogMessages].reverse().slice(0, limit) : changelogMessages.filter(m => BigInt(m.id) > BigInt(after)).slice(0, limit).reverse();

      return Response.json(list);
    }

    if (init?.method === "POST" && path === `/channels/${changelogChannel}/messages`) {
      postedChangelog.push(String(init.body));

      return Response.json({ id: "700000000000000999", channel_id: changelogChannel, author: { id: botId } });
    }

    if (init?.method === "PUT") return new Response(null, { status: 204 });

    return new Response("{}", { status: 404 });
  };

  await runTestEffect(d1, runChangelog(
    { ...TEST_ENV, DISCORD_CHANGELOG_CHANNEL_ID: changelogChannel },
    now,
    withDiscordGlobalLimit(changelogTransport, createDiscordGlobalLimit()),
    [
      { version: "9.9.9", date: "2026-12-17", added: ["new"] },
      { version: "1.0.0", date: "2026-10-26", added: ["old"] },
    ],
  ));
  assert.equal(postedChangelog.length, 1, "only the post-cutoff release is posted; buried legacy release is recovered");
  assert.match(postedChangelog[0] ?? "", /9\.9\.9/u);
  assert.equal(database.prepare("SELECT 1 FROM post_once_attempts WHERE job_key = 'changelog:1.0.0'").get(), undefined);

  const warnings = t.mock.method(console, "warn", () => {});

  await runTestEffect(d1, runChangelog(
    { ...TEST_ENV, DISCORD_CHANGELOG_CHANNEL_ID: changelogChannel },
    "2026-12-16T12:15:00Z",
    withDiscordGlobalLimit(changelogTransport, createDiscordGlobalLimit()),
    [
      { version: "9.10.0", date: "2026-12-17", added: ["after missing"] },
      { version: "1.2.0", date: "2026-10-28", added: ["missing"] },
    ],
  ));
  assert.equal(postedChangelog.length, 2, "absent legacy release is skipped without posting and newer release still posts");
  assert.match(postedChangelog[1] ?? "", /9\.10\.0/u);
  assert.equal(database.prepare("SELECT 1 FROM settings WHERE key = 'bot_changelog:1.2.0'").get(), undefined);
  assert.equal(database.prepare("SELECT value FROM settings WHERE key = 'bot_changelog_unconfirmed:1.2.0'").get()?.["value"], "legacy_unconfirmed");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM bot_log_events WHERE key = 'changelog-legacy-unconfirmed:1.2.0'").get()?.["n"], 1);
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes('"legacy_unconfirmed"')));
});

test("EventStore seeds legacy attempts when upgrading a pre-attempt SQLite database", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-16T12:00:00Z") });
  const sql = sqliteEventSql();
  const initial = new EventStore(sql);

  const input = decodeEventInput({
    kind: "general",
    title: "Guild event",
    startsAt: "2026-12-16T12:15:00.000Z",
    endsAt: "2026-12-16T14:00:00.000Z",
    timeZone: "UTC",
    channelId: "300000000000000001",
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 2, dps: 6 }),
    reminderMinutes: [30, 5],
    publishAt: null,
  });

  const created = initial.create("0000abc000000001", input, "400000000000000001", "2026-12-15T12:00:00.000Z");
  assert.ok("event" in created);
  sql.exec("INSERT INTO event_posts (job_key, result_ref) VALUES ('event-thread', '300000000000000099'), ('start-seen', '2026-12-16T12:00:00.000Z')");
  sql.exec("DROP TABLE event_post_attempts");

  const store = new EventStore(sql);
  assert.equal(store.postAttempt("event:0000abc000000001:moved:2026-12-16T12:00:00.000Z>2026-12-16T12:15:00.000Z", "300000000000000099")?.origin, "legacy");
  assert.equal(store.postAttempt("event:0000abc000000001:reminder:2026-12-16T12:15:00.000Z:30:0", "300000000000000001")?.origin, "legacy");
  assert.equal(store.postAttempt("event:0000abc000000001:reminder:2026-12-16T12:15:00.000Z:5:0", "300000000000000001"), null, "future reminder stays fresh");
  assert.equal(store.postAttempt("event:0000abc000000001:card", "300000000000000001"), null, "unattempted card stays fresh");

  assert.equal(store.updatePostAttempt("event:0000abc000000001:reminder:2026-12-16T12:15:00.000Z:30:0", "300000000000000001", { scanAfter: "700", scanMatchId: "650" }), true);
  assert.deepEqual(store.postAttempt("event:0000abc000000001:reminder:2026-12-16T12:15:00.000Z:30:0", "300000000000000001"), {
    headBeforePost: null,
    scanAfter: "700",
    scanMatchId: "650",
    origin: "legacy",
  });
});

test("moved store post-once fence refuses attempt and result writes after row state changes", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const post = poster(d1);
  const now = "2026-12-16T00:00:00Z";
  const key = "gear-fence-1";

  database.prepare(`
    INSERT INTO gear_deliveries (key, interaction_id, kind, actor_id, loot_id, payload, thread_ref, result_ref, state, created_at, updated_at)
    VALUES (?, 'ix-1', 'candidate', 'actor-1', NULL, '{}', '300000000000000001', NULL, 'pending', ?, ?)
  `).run(key, now, now);

  const ledger = postOnceLedger({
    now: () => now,
    readResultRef: () => Effect.map(Effect.flatMap(GearStore, store => store.getDelivery(key)), row => row?.result_ref ?? null),
    setResultRef: (_jobId, result) => Effect.flatMap(
      Effect.flatMap(GearStore, store => store.setDeliveryResult(key, result, now)),
      saved => saved ? Effect.void : Effect.fail(new D1Failed({ operation: "test.setDeliveryResult", cause: new Error("Gear delivery result was not stored") })),
    ),
    fence: gearDeliveryPostOnceFence(key),
  });

  await post(ledger.beginAttempt(key, "300000000000000001", null));
  assert.notEqual(await post(ledger.readAttempt(key, "300000000000000001")), null);
  await post(ledger.clearAttempt(key, "300000000000000001"));

  let creates = 0;

  const transport: FakeMessageTransport = {
    async listMessages() {
      database.prepare("UPDATE gear_deliveries SET result_ref = '300000000000000001:900', state = 'sent', updated_at = ? WHERE key = ?").run(now, key);

      return [];
    },
    async createMessage() {
      creates += 1;

      return { id: "901" };
    },
    verifyHistoryReadable: async () => true,
  };

  await assert.rejects(
    post(postOnce({ jobId: key, jobKey: key, channelId: "300000000000000001", message: { content: "Loot note" } }, {
      ledger,
      transport: effectTransport(transport),
      botUserId: TEST_ENV.DISCORD_APPLICATION_ID,
    })),
    /Gear delivery result was not stored/u,
  );

  assert.equal(creates, 0);
  assert.equal(await post(ledger.readAttempt(key, "300000000000000001")), null);
  assert.equal(database.prepare("SELECT result_ref FROM gear_deliveries WHERE key = ?").get(key)?.["result_ref"], "300000000000000001:900");
});
