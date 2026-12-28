import { migrate, migrateBefore } from "./core/migrations.ts";
import type { D1Database } from "@tiger/core/d1-types";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, DISCORD_POST_MARKER_PREFIX, PostOnceError, withHiddenMarker, type DiscordMessage } from "@tiger/core/discord";
import { POST_ONCE_MAX_RECOVERY_PAGES, POST_ONCE_PAGE_SIZE } from "@tiger/core/lifecycle/post-once";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { queueDirectMessage } from "../src/raid-post-queue.ts";
import { rankChangeMessage, roleShowsOfficer } from "../src/rank-notice.ts";
import { run } from "./run-effect.ts";

const NOW = "2026-09-23T12:00:00.000Z";

const DM = "800000000000000001";

const THREAD = "700000000000000009";

interface FakeDiscord {
  readonly transport: typeof fetch;
  readonly posted: string[];
}

function discord(refuseDms: boolean): FakeDiscord {
  const posted: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.endsWith("/users/@me/channels")) return Response.json({ id: DM });

    if (init?.method !== "POST") return Response.json([]);

    if (url.includes(`/channels/${DM}/`) && refuseDms) return Response.json({ code: 50007, message: "Cannot send messages to this user" }, { status: 403 });
    posted.push(url.includes(`/channels/${DM}/`) ? "dm" : "thread");

    return Response.json({ id: "900000000000000001", channel_id: url.includes(DM) ? DM : THREAD });
  };

  return { transport, posted };
}

for (const refuseDms of [false, true]) {
  test(`a direct message ${refuseDms ? "falls back to the thread when the member refuses DMs" : "goes to the DM"}`, async () => {
    const { database, d1 } = openMigratedDatabase();
    const sent: string[] = [];
    const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", JOBS: { async send(input: { readonly id: string }) { sent.push(input.id); } } };
    const { transport, posted } = discord(refuseDms);

    await run(env, queueDirectMessage(env, { jobId: "raid-command:test", userId: "300000000000000001", fallbackChannelId: THREAD }, { content: "Hello", allowed_mentions: { parse: [] } }, NOW));
    await run(env, queueDirectMessage(env, { jobId: "raid-command:test", userId: "300000000000000001", fallbackChannelId: THREAD }, { content: "Hello", allowed_mentions: { parse: [] } }, NOW));
    assert.deepEqual(sent, ["raid-command:test"], "queued once");

    const job = await readJob(d1, "raid-command:test");

    await run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
    assert.deepEqual(posted, [refuseDms ? "thread" : "dm"]);
    assert.equal((await readJob(d1, "raid-command:test")).state, "done");
    database.close();
  });
}

test("a rank change DM names the rank, the duties, and the commands they use", () => {
  const text = rankChangeMessage("officer", ["raid_lead", "logistics"]);

  assert.match(text, /Your rank on Tiger Team is now \*\*Officer\*\*\./u);
  assert.match(text, /Your duties: Raid Lead, Logistics Officer\./u);
  assert.match(text, /• Raid Lead: `\/officer raid roster`/u);
  assert.match(text, /https:\/\/tigerteam\.gg\/loot-system/u);
  assert.doesNotMatch(rankChangeMessage("raider", []), /duties/u);
});

test("/officer shows for Manage Events or Administrator only", () => {
  assert.equal(roleShowsOfficer(String(1n << 33n)), true);
  assert.equal(roleShowsOfficer("8"), true);
  assert.equal(roleShowsOfficer("2048"), false);
  assert.equal(roleShowsOfficer("not a number"), false);
});

for (const [code, step] of [[50007, "open"], [50007, "post"], [50278, "open"], [50278, "post"]] as const) {
  for (const fallbackChannelId of [THREAD, null]) {
    test(`a DM that Discord refuses with ${code} when it ${step}s the DM ${fallbackChannelId === null ? "ends without a public post" : "uses the private fallback"} and is no failure`, async t => {
      const { database, d1 } = openMigratedDatabase();
      t.after(() => database.close());
      const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", JOBS: { async send() {} } };
      const fake = discord(false);

      const transport: typeof fetch = async (input, init) => String(input).endsWith("/users/@me/channels") ? step === "open" ? Response.json({ code, message: "Cannot send messages to this user" }, { status: 403 }) : fake.transport(input, init)
        : String(input).includes(`/channels/${DM}/`) ? Response.json({ code, message: "Cannot send messages to this user" }, { status: 403 })
          : fake.transport(input, init);

      await run(env, queueDirectMessage(env, { jobId: `refused-${code}-${step}`, userId: "300000000000000001", fallbackChannelId }, { content: "Private notice" }, NOW));
      const job = await readJob(d1, `refused-${code}-${step}`);

      assert.equal(await run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), true);
      assert.deepEqual(fake.posted, fallbackChannelId === null ? [] : ["thread"]);
      assert.equal((await readJob(d1, job.id)).state, "done");
    });
  }
}

test("a channel post that fails with a DM refusal code is a failure, not an unavailable DM", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", JOBS: { async send() {} } };
  const created = await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "raid-command" }, { id: "channel-post", job_key: "channel-post", kind: "raid_command_post", payload: JSON.stringify({ channel_id: THREAD, message: { content: "Notice" } }), now: NOW })));
  const transport: typeof fetch = async () => Response.json({ code: 50278, message: "No shared server" }, { status: 403 });

  await assert.rejects(run(env, processRaidCommandJob(created.job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), /status 403 \(code 50278\)/u);
  assert.notEqual((await readJob(d1, "channel-post")).state, "done");
});

test("a failed DM channel request keeps the job for a later retry", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", JOBS: { async send() {} } };
  const fake = discord(false);

  const transport: typeof fetch = async () => Response.json({ code: 40003 }, { status: 400 });

  await run(env, queueDirectMessage(env, { jobId: "retry-dm", userId: "300000000000000001", fallbackChannelId: THREAD }, { content: "Alert" }, NOW));
  const job = await readJob(d1, "retry-dm");

  await assert.rejects(run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW))), /status 400 \(code 40003\)/u);
  const retry = await readJob(d1, job.id);

  assert.ok(retry);
  assert.equal(retry.state, "created");
  assert.equal(retry.result_ref, null);
  await run(env, processRaidCommandJob(retry, env, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => new Date("2026-09-23T12:01:00Z")));
  await run(env, processRaidCommandJob(retry, env, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => new Date("2026-09-23T12:02:00Z")));
  assert.deepEqual(fake.posted, ["dm"]);
  assert.equal((await readJob(d1, job.id)).state, "done");
});

test("a saved channel job still posts without a DM channel request", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => database.close());
  const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token" };
  const created = await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "raid-command" }, { id: "old-post", job_key: "old-post", kind: "raid_command_post", payload: JSON.stringify({ channel_id: THREAD, message: { content: "Saved notice" } }), now: NOW })));
  const fake = discord(false);

  const transport: typeof fetch = async (input, init) => {
    assert.ok(!String(input).endsWith("/users/@me/channels"));

    return fake.transport(input, init);
  };

  await run(env, processRaidCommandJob(created.job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.deepEqual(fake.posted, ["thread"]);
});

const BOT = "100000000000000001";

const GUILD = "200000000000000001";

const ACTOR = { member_id: "raid-command" } as const;

async function readJob(d1: D1Database, id: string) {
  const job = await run(d1, Effect.flatMap(JobsStore, store => store.get(ACTOR, { id })));
  assert.ok(job, id);

  return job;
}

function upgradeWithLegacyDmJob(t: TestContext, jobId: string) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");

  t.after(() => database.close());
  const remaining = migrateBefore(database, "169_post_once_attempts.sql");
  database.prepare(
    "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, 'raid_command_post', ?, ?, ?, NULL, ?, ?)",
  ).run(jobId, jobId, JSON.stringify({ recipient_id: "300000000000000001", fallback_channel_id: THREAD, message: { content: "Private notice" } }), "posting", 1, NOW, NOW);
  migrate(database, remaining);

  const d1 = new SqliteD1(database);

  const env = { DB: d1, DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "test-token" };

  async function recover(transport: typeof fetch) {
    const job = await readJob(d1, jobId);

    return run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), () => new Date("2026-09-23T12:15:00.000Z")));
  }

  return { database, d1, env, recover };
}

function noiseMessages(channelId: string, startId: bigint, count: number): DiscordMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String(startId + BigInt(index)),
    channel_id: channelId,
    author: { id: "400000000000000002" },
    content: "noise",
  }));
}

function pageFor(list: readonly DiscordMessage[], url: URL): DiscordMessage[] {
  const after = url.searchParams.get("after");
  const limit = Number(url.searchParams.get("limit") ?? "25");

  return after === null
    ? [...list].reverse().slice(0, limit)
    : list.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse();
}

function markedMessage(channelId: string, id: string, jobKey: string): DiscordMessage {
  const payload = withHiddenMarker({ content: "Private notice" }, `${DISCORD_POST_MARKER_PREFIX}${jobKey}`);

  return { id, channel_id: channelId, author: { id: BOT }, content: payload.content };
}

interface RecoveryTransportOptions {
  readonly dmOpen?: "ok" | { readonly status: number; readonly code?: number | undefined } | undefined;
  readonly dmHistory?: "error-50007" | "error-50278" | "error-503" | readonly DiscordMessage[] | undefined;
  readonly fallbackHistory: readonly DiscordMessage[];
  readonly fallbackReadable?: boolean | undefined;
}

function recoveryTransport(options: RecoveryTransportOptions) {
  const creates: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? "GET";

    if (method === "POST" && path === "/users/@me/channels") {
      if (options.dmOpen === undefined || options.dmOpen === "ok") return Response.json({ id: DM, type: 1 });

      return Response.json(options.dmOpen.code === undefined ? { message: "error" } : { code: options.dmOpen.code, message: "refused" }, { status: options.dmOpen.status });
    }

    if (method === "POST" && path.endsWith("/messages")) {
      creates.push(path);

      return Response.json({ id: "900000000000000999", channel_id: path.includes(DM) ? DM : THREAD });
    }

    if (method === "GET" && path === `/channels/${DM}/messages`) {
      if (options.dmHistory === "error-50007") return Response.json({ code: 50007 }, { status: 403 });

      if (options.dmHistory === "error-50278") return Response.json({ code: 50278 }, { status: 403 });

      if (options.dmHistory === "error-503") return Response.json({ message: "unavailable" }, { status: 503 });

      return Response.json(pageFor(options.dmHistory ?? [], url));
    }

    if (method === "GET" && path === `/channels/${THREAD}/messages`) {
      return Response.json(pageFor(options.fallbackHistory, url));
    }

    if (method === "GET" && path === `/channels/${DM}`) return Response.json({ id: DM, type: 1 });

    if (method === "GET" && path === `/channels/${THREAD}`) return Response.json({ id: THREAD, guild_id: GUILD, type: 0, permission_overwrites: [] });

    if (method === "GET" && path === `/guilds/${GUILD}/roles`) {
      const permissions = (1n << 10n) | (options.fallbackReadable === false ? 0n : 1n << 16n);

      return Response.json([{ id: GUILD, permissions: String(permissions) }]);
    }

    if (method === "GET" && path === `/guilds/${GUILD}/members/${BOT}`) return Response.json({ user: { id: BOT }, roles: [] });

    throw new Error(`Unexpected request: ${method} ${path}`);
  };

  return { transport, creates };
}

test("legacy DM job recovers a pre-upgrade accepted fallback when DM refuses or has no match, without new sends", async t => {
  const cases: ReadonlyArray<{ readonly name: string; readonly dmOpen?: RecoveryTransportOptions["dmOpen"]; readonly dmHistory?: RecoveryTransportOptions["dmHistory"] }> = [
    { name: "DM open refused 50007", dmOpen: { status: 403, code: 50007 } },
    { name: "DM open refused 50278", dmOpen: { status: 400, code: 50278 } },
    { name: "DM history refused 50007", dmOpen: "ok", dmHistory: "error-50007" },
    { name: "DM history empty", dmOpen: "ok", dmHistory: [] },
  ];

  for (const scenario of cases) {
    const jobId = `raid-command:legacy-fb:${scenario.name.replaceAll(" ", "-")}`;
    const { database, d1, recover } = upgradeWithLegacyDmJob(t, jobId);

    const fallbackId = "900000000000000050";

    const fallbackHistory = [
      markedMessage(THREAD, fallbackId, `${jobId}:fallback`),
      ...noiseMessages(THREAD, 900_000_000_000_000_051n, 125),
    ];

    const fake = recoveryTransport({
      dmOpen: scenario.dmOpen,
      dmHistory: scenario.dmHistory,
      fallbackHistory,
    });

    await recover(fake.transport);
    const done = await readJob(d1, jobId);
    assert.equal(fake.creates.length, 0, scenario.name);
    assert.equal(done.state, "done", scenario.name);
    assert.equal(done.result_ref, `${THREAD}:${fallbackId}`, scenario.name);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key IN (?, ?)").get(jobId, `${jobId}:fallback`)?.["n"], 0, scenario.name);
  }
});

test("legacy DM job recovers DM when fallback is absent, and fails closed on absent, duplicate, transient DM, or unreadable fallback", async t => {
  {
    const jobId = "raid-command:legacy-dm-only";
    const { database, d1, recover } = upgradeWithLegacyDmJob(t, jobId);
    const dmId = "900000000000000010";
    const fake = recoveryTransport({ dmHistory: [markedMessage(DM, dmId, jobId)], fallbackHistory: [] });

    await recover(fake.transport);
    const done = await readJob(d1, jobId);
    assert.equal(fake.creates.length, 0);
    assert.equal(done.state, "done");
    assert.equal(done.result_ref, `${DM}:${dmId}`);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key IN (?, ?)").get(jobId, `${jobId}:fallback`)?.["n"], 0);
  }

  {
    const jobId = "raid-command:legacy-both";
    const { database, d1, recover } = upgradeWithLegacyDmJob(t, jobId);

    const fake = recoveryTransport({
      dmHistory: [markedMessage(DM, "900000000000000011", jobId)],
      fallbackHistory: [markedMessage(THREAD, "900000000000000012", `${jobId}:fallback`)],
    });

    await assert.rejects(
      recover(fake.transport),
      error => error instanceof PostOnceError && error.reason === "duplicate",
    );
    const after = await readJob(d1, jobId);
    assert.equal(fake.creates.length, 0);
    assert.equal(after.state, "created");
    assert.equal(after.result_ref, null);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key IN (?, ?)").get(jobId, `${jobId}:fallback`)?.["n"], 2);
  }

  {
    const jobId = "raid-command:legacy-refused-absent";
    const { database, d1, recover } = upgradeWithLegacyDmJob(t, jobId);
    const fake = recoveryTransport({ dmOpen: { status: 403, code: 50007 }, fallbackHistory: [] });

    await assert.rejects(recover(fake.transport), /50007/u);
    const after = await readJob(d1, jobId);
    assert.equal(fake.creates.length, 0);
    assert.equal(after.state, "created");
    assert.equal(after.result_ref, null);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key IN (?, ?)").get(jobId, `${jobId}:fallback`)?.["n"], 2);
  }

  {
    const jobId = "raid-command:legacy-none";
    const { d1, recover } = upgradeWithLegacyDmJob(t, jobId);
    const fake = recoveryTransport({ dmHistory: [], fallbackHistory: [] });

    await assert.rejects(
      recover(fake.transport),
      error => error instanceof PostOnceError && error.reason === "legacy_unconfirmed",
    );
    assert.equal(fake.creates.length, 0);
    assert.equal((await readJob(d1, jobId)).state, "created");
  }

  {
    const jobId = "raid-command:legacy-dm-503";
    const { d1, recover } = upgradeWithLegacyDmJob(t, jobId);
    const fake = recoveryTransport({ dmHistory: "error-503", fallbackHistory: [markedMessage(THREAD, "900000000000000020", `${jobId}:fallback`)] });

    await assert.rejects(recover(fake.transport), /503/u);
    assert.equal(fake.creates.length, 0);
    assert.equal((await readJob(d1, jobId)).result_ref, null);
  }

  {
    const jobId = "raid-command:legacy-fb-unreadable";
    const { d1, recover } = upgradeWithLegacyDmJob(t, jobId);

    const fake = recoveryTransport({
      dmOpen: { status: 403, code: 50007 },
      fallbackHistory: [markedMessage(THREAD, "900000000000000030", `${jobId}:fallback`), ...noiseMessages(THREAD, 900_000_000_000_000_031n, 99)],
      fallbackReadable: false,
    });

    await assert.rejects(
      recover(fake.transport),
      error => error instanceof PostOnceError && error.reason === "unreadable",
    );
    assert.equal(fake.creates.length, 0);
    assert.equal((await readJob(d1, jobId)).result_ref, null);
  }
});

test("legacy DM recovery resumes past the page limit before confirming fallback, and post-upgrade open fallback recovers without sending a new DM", async t => {
  const jobId = "raid-command:legacy-dm-paged";
  const { database, d1, env, recover } = upgradeWithLegacyDmJob(t, jobId);
  const fallbackId = "900000000000000077";

  const fake = recoveryTransport({
    dmHistory: noiseMessages(DM, 900_000_000_000_001_000n, POST_ONCE_MAX_RECOVERY_PAGES * POST_ONCE_PAGE_SIZE + 5),
    fallbackHistory: [markedMessage(THREAD, fallbackId, `${jobId}:fallback`)],
  });

  await assert.rejects(
    recover(fake.transport),
    error => error instanceof PostOnceError && error.reason === "incomplete",
  );
  assert.equal((await readJob(d1, jobId)).result_ref, null);

  const second = await readJob(d1, jobId);
  await run(env, processRaidCommandJob(second, env, withDiscordGlobalLimit(fake.transport, createDiscordGlobalLimit()), () => new Date("2026-09-23T12:16:00.000Z")));
  const done = await readJob(d1, jobId);
  assert.equal(fake.creates.length, 0);
  assert.equal(done.state, "done");
  assert.equal(done.result_ref, `${THREAD}:${fallbackId}`);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key IN (?, ?)").get(jobId, `${jobId}:fallback`)?.["n"], 0);

  const fresh = openMigratedDatabase();
  t.after(() => fresh.database.close());
  const freshEnv = { DB: fresh.d1, DISCORD_APPLICATION_ID: BOT, DISCORD_GUILD_ID: GUILD, DISCORD_BOT_TOKEN: "test-token", JOBS: { async send() {} } };
  const fbJobId = "raid-command:post-169-fb-open";
  await run(freshEnv, queueDirectMessage(freshEnv, { jobId: fbJobId, userId: "300000000000000001", fallbackChannelId: THREAD }, { content: "Private notice" }, NOW));
  fresh.database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES (?, ?, NULL, 'attempt', ?)").run(`${fbJobId}:fallback`, THREAD, NOW);
  const fbFake = recoveryTransport({ dmHistory: [], fallbackHistory: [markedMessage(THREAD, "900000000000000088", `${fbJobId}:fallback`)] });
  const fbJob = await readJob(fresh.d1, fbJobId);

  await run(freshEnv, processRaidCommandJob(fbJob, freshEnv, withDiscordGlobalLimit(fbFake.transport, createDiscordGlobalLimit()), () => new Date(NOW)));
  assert.equal(fbFake.creates.length, 0);
  assert.equal((await readJob(fresh.d1, fbJobId)).result_ref, `${THREAD}:900000000000000088`);

  const dmJobId = "raid-command:post-169-dm-open";
  await run(freshEnv, queueDirectMessage(freshEnv, { jobId: dmJobId, userId: "300000000000000001", fallbackChannelId: THREAD }, { content: "Private notice" }, NOW));
  fresh.database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, head_before_post, origin, updated_at) VALUES (?, ?, NULL, 'attempt', ?)").run(dmJobId, DM, NOW);
  const dmFake = recoveryTransport({ dmOpen: { status: 403, code: 50007 }, fallbackHistory: [] });
  const dmJob = await readJob(fresh.d1, dmJobId);

  await assert.rejects(run(freshEnv, processRaidCommandJob(dmJob, freshEnv, withDiscordGlobalLimit(dmFake.transport, createDiscordGlobalLimit()), () => new Date(NOW))), /50007/u);
  assert.equal(dmFake.creates.length, 0);
  assert.equal((await readJob(fresh.d1, dmJobId)).state, "created");
});
