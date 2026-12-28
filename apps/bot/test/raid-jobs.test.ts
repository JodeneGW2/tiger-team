import { discordCall } from "./discord-call.ts";
import assert from "node:assert/strict";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Value } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import { DEFAULT_JOB_STALE_AFTER_MS, JobsStore } from "../src/stores/jobs-store.ts";
import { MAX_JOB_ATTEMPTS } from "@tiger/core/lifecycle/job";
import { noopTelemetry, createTelemetry, type TelemetryAttributes } from "@tiger/core/telemetry";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { processRaidJob, runRaidMaintenance, type RaidJobEnv } from "../src/raid-jobs.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, OTHER_CODE, guildReports, searchHit } from "./warcraftlogs-fixture.ts";

interface EnvironmentFixture {
  readonly env: WithDb<RaidJobEnv>;
  readonly database: DatabaseSync;
}

function seedRaid(database: EnvironmentFixture["database"]): void {
  database.prepare("INSERT INTO raids (starts_at, ends_at, instance, size, is_optional, status) VALUES ('2026-12-14T02:00:00Z', '2026-12-14T04:00:00Z', 'Hyjal Summit', 20, 0, 'planned')").run();
}

function pinClock(t: TestContext, at: string): void {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
}

function environment(sent: string[]): EnvironmentFixture {
  const { database, d1 } = openMigratedDatabase();

  return {
    database,
    env: {
      PUBLIC_SITE_ORIGIN: "https://tiger.example.test",
      DB: d1,
      JOBS: {
        async send(input): Promise<void> {
          sent.push(input.id);
        },
      },
      DISCORD_BOT_TOKEN: "test-bot-token",
      DISCORD_APPLICATION_ID: "100000000000000001",
      DISCORD_GUILD_ID: "200000000000000001",
      DISCORD_RAID_CHANNEL_ID: "300000000000000001",
      DISCORD_REVIEW_CHANNEL_ID: "300000000000000002",
      FORM_SECRET: "test-form-secret-at-least-32-chars!",
      AI: { async run() { return { response: "" }; } },
      AI_GATEWAY_NAME: "test-gateway",
      AI_REVIEW_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    },
  };
}

const decodePostedPayload = Schema.decodeUnknownSync(looseStruct({
  content: Schema.optional(Schema.String),
  embeds: Schema.optional(Schema.Array(looseStruct({ description: Schema.optional(Schema.String) }))),
}));

const decodeMentionBody = Schema.decodeUnknownSync(Schema.Struct({
  content: Schema.String,
  allowed_mentions: Schema.Struct({ users: Schema.Array(Schema.String) }),
}));

const decodeContentBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }));

test("raid maintenance creates no raid and enqueues each due effect of an old raid once", async () => {
  const sent: string[] = [];
  const { database, env } = environment(sent);

  seedRaid(database);
  const reminderTime = "2026-12-14T01:30:00Z";

  await runEffect(env, runRaidMaintenance(env, reminderTime, noopTelemetry));
  await runEffect(env, runRaidMaintenance(env, reminderTime, noopTelemetry));

  const firstRaid = database.prepare(`
    SELECT id, starts_at, ends_at, status
    FROM raids ORDER BY starts_at LIMIT 1
  `).get();

  const jobs = database.prepare("SELECT id, kind, state FROM jobs ORDER BY id").all().map((row) => ({ ...row }));

  assert.deepEqual({ ...firstRaid }, {
    id: 1,
    starts_at: "2026-12-14T02:00:00Z",
    ends_at: "2026-12-14T04:00:00Z",
    status: "planned",
  });
  assert.deepEqual(jobs, [{ id: "raid_reminder:1", kind: "raid_reminder", state: "enqueued" }]);
  assert.deepEqual(sent, ["raid_reminder:1"]);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM raids").get()?.["count"], 1, "maintenance adds no regular raid");

  database.prepare("UPDATE raids SET event_id = 'abcdef0123456789' WHERE id = 1").run();
  database.prepare("DELETE FROM jobs").run();
  await runEffect(env, runRaidMaintenance(env, reminderTime, noopTelemetry));
  assert.deepEqual(database.prepare("SELECT id FROM jobs").all(), []);
});

test("raid maintenance skips cancelled raids and moves active raids through their lifecycle", async () => {
  const cancelledSent: string[] = [];
  const cancelled = environment(cancelledSent);

  cancelled.database.prepare(`
    INSERT INTO raids (starts_at, ends_at, instance, size, is_optional, status)
    VALUES (?, ?, 'Hyjal Summit', 20, 0, 'cancelled')
  `).run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");

  await runEffect(cancelled.env, runRaidMaintenance(cancelled.env, "2026-12-14T01:30:00Z", noopTelemetry));

  assert.deepEqual(cancelled.database.prepare("SELECT kind FROM jobs").all(), []);
  assert.deepEqual(cancelledSent, []);

  const sent: string[] = [];
  const active = environment(sent);

  seedRaid(active.database);

  await runEffect(active.env, runRaidMaintenance(active.env, "2026-12-14T02:00:00Z", noopTelemetry));
  assert.equal(active.database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "live");

  await runEffect(active.env, runRaidMaintenance(active.env, "2026-12-14T04:00:00Z", noopTelemetry));
  assert.equal(active.database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "done");
  assert.deepEqual(
    active.database.prepare("SELECT kind FROM jobs ORDER BY kind").all().map((row) => ({ ...row })),
    [{ kind: "raid_card" }, { kind: "raid_thread" }],
  );
  assert.deepEqual(sent, ["raid_card:1", "raid_thread:1"]);
});

const WCL_OFFICERS = "300000000000000003";

function linkEnvironment(sent: string[]) {
  const { database, env } = environment(sent);

  seedRaid(database);

  return { database, env: { ...env, ...ENV_SECRETS, DISCORD_OFFICERS_CHANNEL_ID: WCL_OFFICERS } };
}

async function runJob(env: WithDb<RaidJobEnv>, id: string, transport: typeof fetch): Promise<boolean> {
  const job = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-automation" }, { id })));

  assert.ok(job, `maintenance should create ${id}`);

  return runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
}

test("the raid thread job opens one thread for the raid", async t => {
  pinClock(t, "2026-12-14T04:01:00Z");
  const { database, env } = environment([]);
  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init));

    return Response.json(init?.method === "GET" ? { threads: [] } : { id: "500000000000000001", name: "Hyjal Summit loot · raid-1" });
  };

  seedRaid(database);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:01:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_thread:1", transport), true);
  assert.equal(await runJob(env, "raid_thread:1", transport), true);

  assert.deepEqual(calls, [
    "GET /api/v10/guilds/200000000000000001/threads/active Bot test-bot-token null",
    'POST /api/v10/channels/300000000000000002/threads Bot test-bot-token application/json {"name":"Hyjal Summit loot · raid-1","type":11,"auto_archive_duration":1440}',
  ]);
  assert.equal(database.prepare("SELECT discord_thread FROM raids WHERE id = 1").get()?.["discord_thread"], "500000000000000001");
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_thread:1'").get() },
    { state: "done", result_ref: "500000000000000001" },
  );
});

test("maintenance links the log report 20 minutes after a raid, and tries again 2 hours later", async t => {
  pinClock(t, "2026-12-14T04:20:00Z");
  const sent: string[] = [];
  const { database, env } = linkEnvironment(sent);
  const linkJobs = () => database.prepare("SELECT id FROM jobs WHERE kind LIKE 'raid_log_link%' ORDER BY id").all().map(row => row["id"]);
  let uploaded = false;
  const fake = new FakeWcl().standard().on("GuildReports", () => guildReports(uploaded ? [searchHit(CODE)] : []));
  database.prepare("INSERT INTO live_pulls (report_code, fight, raid_id, boss, pull_number, state, created_at, updated_at) VALUES (?, 2, 1, 'Rage Winterchill', 1, 'posted', ?, ?)").run(CODE, "2026-12-14T03:00:00Z", "2026-12-14T03:00:00Z");

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:19:00Z", noopTelemetry));
  assert.deepEqual(linkJobs(), []);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:20:00Z", noopTelemetry));
  assert.deepEqual(linkJobs(), ["raid_log_link:1"]);
  assert.equal(await runJob(env, "raid_log_link:1", fake.fetch), true);
  assert.equal(database.prepare("SELECT result_ref FROM jobs WHERE id = 'raid_log_link:1'").get()?.["result_ref"], "wcl:none");

  uploaded = true;
  t.mock.timers.setTime(Date.parse("2026-12-14T06:20:00Z"));
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:19:00Z", noopTelemetry));
  assert.deepEqual(linkJobs(), ["raid_log_link:1"]);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:20:00Z", noopTelemetry));
  assert.deepEqual(linkJobs(), ["raid_log_link:1", "raid_log_link_late:1"]);
  assert.equal(await runJob(env, "raid_log_link_late:1", fake.fetch), true);

  assert.deepEqual(
    { ...database.prepare("SELECT report_code, link_method, linked_by FROM raid_wcl_reports WHERE raid_id = 1").get() },
    { report_code: CODE, link_method: "discovered", linked_by: "raid-automation" },
  );
  assert.equal(await runJob(env, "raid_log_link_late:1", fake.fetch), true);
  assert.equal(fake.count("GuildReports"), 2);
  assert.deepEqual(fake.unexpected, []);
});

test("a late link job tries again when Warcraft Logs does not answer", async t => {
  pinClock(t, "2026-12-14T06:20:00Z");
  const { database, env } = linkEnvironment([]);
  let down = true;
  const fake = new FakeWcl().standard().on("GuildReports", () => down ? new Response("down", { status: 503 }) : guildReports([searchHit(CODE)]));

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:20:00Z", noopTelemetry));
  await assert.rejects(runJob(env, "raid_log_link_late:1", fake.fetch));
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);

  down = false;
  t.mock.timers.setTime(Date.parse("2026-12-14T06:20:00Z") + DEFAULT_JOB_STALE_AFTER_MS + 1);
  assert.equal(await runJob(env, "raid_log_link_late:1", fake.fetch), true);
  assert.equal(database.prepare("SELECT report_code FROM raid_wcl_reports WHERE raid_id = 1").get()?.["report_code"], CODE);
});

test("a long raid name keeps the thread marker", async t => {
  pinClock(t, "2026-12-14T04:01:00Z");
  const { database, env } = environment([]);
  let name = "";

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json({ threads: [] });
    name = Schema.decodeUnknownSync(looseStruct({ name: Schema.String }))(JSON.parse(String(init?.body))).name;

    return Response.json({ id: "500000000000000001", name });
  };

  seedRaid(database);
  database.prepare("UPDATE raids SET instance = ? WHERE id = 1").run("Barrow Deeps ".repeat(12));
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:01:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_thread:1", transport), true);
  assert.equal(name.length, 100);
  assert.ok(name.endsWith(" · raid-1"));
});

test("a late link job of a raid that has its report reads nothing", async t => {
  pinClock(t, "2026-12-14T06:20:00Z");
  const { database, env } = linkEnvironment([]);
  const fake = new FakeWcl();

  database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', 'x', ?)").run(CODE, "2026-12-14T04:05:00Z");
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:20:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_log_link_late:1", fake.fetch), true);

  assert.equal(database.prepare("SELECT result_ref FROM jobs WHERE id = 'raid_log_link_late:1'").get()?.["result_ref"], "wcl:already_linked");
  assert.deepEqual(fake.calls, []);
});

test("two reports that fit link none, and the officers are asked one time", async t => {
  pinClock(t, "2026-12-14T06:20:00Z");
  const sent: string[] = [];
  const { database, env } = linkEnvironment(sent);
  const fake = new FakeWcl().standard().on("GuildReports", () => guildReports([searchHit(CODE), searchHit(OTHER_CODE)]));

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:20:00Z", noopTelemetry));
  sent.length = 0;
  assert.equal(await runJob(env, "raid_log_link:1", fake.fetch), true);
  assert.equal(await runJob(env, "raid_log_link_late:1", fake.fetch), true);

  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_wcl_reports").get()?.["n"], 0);
  assert.deepEqual(sent, ["wcl-pick:1"]);
  assert.match(String(database.prepare("SELECT payload FROM jobs WHERE id = 'wcl-pick:1'").get()?.["payload"]), /more than one report fits raid #1/u);
});

test("a cancelled raid gets no thread and no log link", async t => {
  pinClock(t, "2026-12-14T06:20:00Z");
  const sent: string[] = [];
  const { database, env } = linkEnvironment(sent);
  const fake = new FakeWcl();

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:20:00Z", noopTelemetry));
  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();
  sent.length = 0;
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T06:20:00Z", noopTelemetry));

  assert.deepEqual(sent, []);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'raid_log_link_late:1'").get()?.["n"], 0);
  assert.equal(await runJob(env, "raid_log_link:1", fake.fetch), true);
  assert.equal(await runJob(env, "raid_thread:1", fake.fetch), true);
  assert.deepEqual(
    database.prepare("SELECT id, state, result_ref FROM jobs WHERE id IN ('raid_log_link:1', 'raid_thread:1') ORDER BY id").all().map(row => ({ ...row })),
    [
      { id: "raid_log_link:1", state: "done", result_ref: "skipped:cancelled" },
      { id: "raid_thread:1", state: "done", result_ref: "skipped:cancelled" },
    ],
  );
  assert.deepEqual(fake.calls, []);
});

test("the raid thread job logs the fallback and opens the thread in officers", async t => {
  pinClock(t, "2026-12-14T04:01:00Z");
  const officers = "300000000000000003";
  const thread = "500000000000000001";
  const warn = t.mock.method(console, "warn", () => {});

  for (const configured of ["300000000000000002", ""]) {
    const { database, env } = environment([]);
    seedRaid(database);
    await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:01:00Z", noopTelemetry));
    const channels: string[] = [];

    const transport: typeof fetch = async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname;

      if (path.endsWith("/threads/active")) return Response.json({ threads: [] });
      assert.equal(init?.method, "POST");
      const channel = path.split("/")[4] ?? "";
      channels.push(channel);

      if (configured && channel === configured) return Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 });
      assert.equal(channel, officers);

      return Response.json({ id: thread, name: "Hyjal Summit loot · raid-1" });
    };

    assert.equal(await runJob({ ...env, DISCORD_REVIEW_CHANNEL_ID: configured, DISCORD_OFFICERS_CHANNEL_ID: officers }, "raid_thread:1", transport), true);
    assert.deepEqual(channels, configured ? [configured, officers] : [officers]);
    assert.equal(database.prepare("SELECT discord_thread FROM raids WHERE id = 1").get()?.["discord_thread"], thread);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [JSON.stringify({
      event: "raid_thread_channel_fallback", raid_id: 1, configured_channel_id: configured || null, officers_channel_id: officers,
    })]);
    database.close();
  }
});

test("an expired raid reminder completes without a Discord post", async () => {
  const { database, env } = environment([]);
  const raidStart = "2026-09-01T02:00:00Z";

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, ?, ?, 'Test Raid', 20, 'done')")
    .run(raidStart, "2026-09-01T04:00:00Z");
  database.prepare(`
    INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
    VALUES ('raid_reminder:1', 'raid_reminder:1', 'raid_reminder', '{"raid_id":1}', 'enqueued', 0, ?, ?)
  `).run(raidStart, raidStart);

  const transport: typeof fetch = async () => { throw new Error("Expired reminder must not post"); };

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
    { state: "done", result_ref: "skipped:expired" });
});

test("a raid card with a very long roster keeps whole names, says how many are left, and still shows the boss order", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");
  const { database, env } = environment([]);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'planned')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, status, pulls, position) VALUES (1, 'Rage Winterchill', 'progress', 2, 1), (1, 'Anetheron', 'progress', 0, 2)").run();

  for (let index = 0; index < 300; index++) {
    const id = `4000000000000${String(index).padStart(5, "0")}`;

    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(id, `Raider ${String(index).padStart(3, "0")} with a long name`, "2026-09-01T00:00:00Z");
    database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, ?, 'in', ?)").run(id, "2026-12-13T00:00:00Z");
  }

  let body = "";

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);
    body = String(init?.body ?? "");

    return Response.json({ id: "600000000000000001", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:45:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_card:1", transport), true);
  const description = decodePostedPayload(JSON.parse(body)).embeds?.[0]?.description ?? "";

  assert.ok(description.length <= 4_000);
  assert.match(description, /\n• no character linked \(Raider \d{3} with a long name\) · Signed up\n\+\d+ more\n\n\*\*Boss order\*\*\n1\. Rage Winterchill\n2\. Anetheron$/u);
  assert.ok(description.split("\n").filter(line => line.startsWith("• ")).every(line => line.endsWith(" · Signed up")), "no name is cut in the middle");
});

test("raid job posts reminder, card, and last-pull payloads from SQLite state", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");
  const sent: string[] = [];
  const { database, env } = environment(sent);
  const memberId = "400000000000000011";
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(memberId, "Raid Member", "2026-09-01T00:00:00Z");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'planned')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");
  const linked = database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Willow', 'Brook ', 'mage', '', 'ranged', 1)").run(memberId).lastInsertRowid;
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, ?, 'in', ?)").run(memberId, linked, "2026-12-13T00:00:00Z");
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000012', 'Nobody Linked', 'raider', '[]', ?)").run("2026-09-01T00:00:00Z");
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, '400000000000000012', 'reserve', ?)").run("2026-12-13T00:00:00Z");
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, status, pulls, position) VALUES (1, 'Rage Winterchill', 'progress', 2, 1)").run();

  const posted: { readonly path: string; readonly body: string }[] = [];
  const messageIds = ["600000000000000001", "600000000000000002", "600000000000000003"];

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (init?.method === "GET") return Response.json([]);

    const id = messageIds[posted.length];
    assert.ok(id, "the test transport received an unexpected post");
    posted.push({ path, body: String(init?.body ?? "") });

    return Response.json({ id, channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:45:00Z", noopTelemetry));
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T03:50:00Z", noopTelemetry));

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(await runJob(env, "raid_card:1", transport), true);
  t.mock.timers.setTime(Date.parse("2026-12-14T03:50:00Z"));
  assert.equal(await runJob(env, "raid_last_pull:1", transport), true);

  assert.deepEqual(posted.map((entry) => entry.path), [
    "/api/v10/channels/300000000000000001/messages",
    "/api/v10/channels/300000000000000001/messages",
    "/api/v10/channels/300000000000000001/messages",
  ]);
  const payloads = posted.map((entry) => decodePostedPayload(JSON.parse(entry.body)));
  assert.equal(payloads[0]?.content?.replace(/ \u2060[\u200B\u200C]{64}$/u, ""), `Raid in 30 minutes. Be at the instance, repaired and ready, by <t:${Date.parse("2026-12-14T01:55:00Z") / 1_000}:t>.`);
  assert.match(payloads[1]?.embeds?.[0]?.description ?? "", /^Start <t:\d+:F>\n\n\*\*Roster\*\*\n• /u, "the start comes first, then the roster");
  assert.match(payloads[1]?.embeds?.[0]?.description ?? "", /\n\n\*\*Boss order\*\*\n1\. Rage Winterchill$/u, "the boss order is a numbered list");
  assert.match(payloads[1]?.embeds?.[0]?.description ?? "", /^• Willow Brook · Signed up$/mu, "the card names the linked character");
  assert.match(payloads[1]?.embeds?.[0]?.description ?? "", /^• no character linked \(Nobody Linked\) · /mu, "a missing character keeps the alias beside the mark");
  assert.doesNotMatch(payloads[1]?.embeds?.[0]?.description ?? "", /Raid Member/u, "the Discord alias is no name");
  assert.equal(payloads[2]?.content?.replace(/ \u2060[\u200B\u200C]{64}$/u, ""), `Last pull window. No new boss after <t:${Date.parse("2026-12-14T03:50:00Z") / 1_000}:t>.`);
  assert.deepEqual(
    database.prepare("SELECT id, state, result_ref FROM jobs WHERE id IN ('raid_reminder:1', 'raid_card:1', 'raid_last_pull:1') ORDER BY id").all().map((row) => ({ ...row })),
    [
      { id: "raid_card:1", state: "done", result_ref: "300000000000000001:600000000000000002" },
      { id: "raid_last_pull:1", state: "done", result_ref: "300000000000000001:600000000000000003" },
      { id: "raid_reminder:1", state: "done", result_ref: "300000000000000001:600000000000000001" },
    ],
  );
});

test("the raid card lists current members only", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");
  const sent: string[] = [];
  const { database, env } = environment(sent);
  const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, 'raider', '[]', ?, ?)");

  insert.run("400000000000000011", "Stays Here", "2026-09-01T00:00:00Z", null);
  insert.run("400000000000000012", "Left Server", "2026-09-01T00:00:00Z", "2026-12-13T00:00:00Z");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'planned')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");
  database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1, '400000000000000011', 'in', ?), (1, '400000000000000012', 'in', ?)").run("2026-12-12T00:00:00Z", "2026-12-12T00:00:00Z");
  let body = "";

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);
    body = String(init?.body ?? "");

    return Response.json({ id: "600000000000000001", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:45:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_card:1", transport), true);
  assert.match(body, /Stays Here/u);
  assert.doesNotMatch(body, /Left Server/u);
});

test("maintenance re-sends a lost raid job once per stale window and stops at the attempt cap", async t => {
  const sent: string[] = [];
  const { database, env } = environment(sent);

  t.mock.method(console, "error", () => {});
  seedRaid(database);
  database.prepare("UPDATE raids SET status = 'done' WHERE id = 1").run();
  database.prepare("INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at) VALUES ('raid_reminder:1', 'raid_reminder:1', 'raid_reminder', '{\"raid_id\":1}', 'running', 0, '2026-12-14T01:00:00Z', '2026-12-14T01:00:00Z')").run();

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:20:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"]);

  const claimed = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.claim({ member_id: "raid-automation" }, { id: "raid_reminder:1", now: "2026-12-14T01:20:05Z" })));
  assert.equal(claimed?.attempts, 1);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:25:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"]);

  database.prepare("UPDATE jobs SET attempts = ?, updated_at = '2026-12-14T01:00:00Z'").run(MAX_JOB_ATTEMPTS - 1);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:25:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1", "raid_reminder:1"]);

  database.prepare("UPDATE jobs SET attempts = ?, updated_at = '2026-12-14T01:00:00Z'").run(MAX_JOB_ATTEMPTS);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:25:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1", "raid_reminder:1"]);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'raid_reminder:1'").get()?.["state"], "failed");
  database.close();
});

test("raid maintenance leaves a created job recoverable after queue send failure", async () => {
  let sends = 0;
  const { database, env: baseEnv } = environment([]);

  seedRaid(database);
  let fail = true;

  const env: WithDb<RaidJobEnv> = {
    ...baseEnv,
    JOBS: {
      async send(): Promise<void> {
        sends += 1;

        if (fail) {
          fail = false;
          throw new Error("queue unavailable");
        }
      },
    },
  };

  await assert.rejects(runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry)), /queue unavailable/u);
  assert.deepEqual({ ...database.prepare("SELECT state FROM jobs WHERE id = 'raid_reminder:1'").get() }, { state: "created" });

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  assert.equal(sends, 2);
  assert.deepEqual({ ...database.prepare("SELECT state FROM jobs WHERE id = 'raid_reminder:1'").get() }, { state: "enqueued" });
});

test("concurrent maintenance deliveries produce one Discord effect and one durable completion", async t => {
  pinClock(t, "2026-12-14T01:30:00Z");
  const deliveries: string[] = [];
  const { database, env: baseEnv } = environment(deliveries);

  seedRaid(database);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  const env: WithDb<RaidJobEnv> = {
    ...baseEnv,
    JOBS: {
      async send(input): Promise<void> {
        deliveries.push(input.id);
        await gate;
      },
    },
  };

  const firstMaintenance = runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  const secondMaintenance = runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  await Promise.resolve();
  release?.();
  await Promise.all([firstMaintenance, secondMaintenance]);
  assert.deepEqual(deliveries, ["raid_reminder:1", "raid_reminder:1"]);

  const queued = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-automation" }, { id: "raid_reminder:1" })));
  assert.ok(queued);
  let posts = 0;

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);

    posts += 1;

    return Response.json({ id: "600000000000000011", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  await Promise.all([
    runEffect(env, processRaidJob(queued, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
    runEffect(env, processRaidJob(queued, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))),
  ]);

  assert.equal(posts, 1);
  assert.deepEqual(
    { ...database.prepare("SELECT state, attempts, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
    { state: "done", attempts: 1, result_ref: "300000000000000001:600000000000000011" },
  );
});

test("an optional raid gets no last pull post", async () => {
  const { database, env } = environment([]);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 1, 'live')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T03:50:00Z", noopTelemetry));

  assert.equal(await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-automation" }, { id: "raid_last_pull:1" }))), null);
});

test("an official raid's last pull also goes to #officers and tags the raid leads", async t => {
  pinClock(t, "2026-12-14T03:50:00Z");
  const { database, env: base } = environment([]);
  const env = { ...base, DISCORD_OFFICERS_CHANNEL_ID: "300000000000000009" };
  const lead = "400000000000000021";
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raid Lead', 'officer', '[\"raid_lead\"]', ?)").run(lead, "2026-09-01T00:00:00Z");
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('400000000000000022', 'Loot Officer', 'officer', '[\"loot\"]', ?)").run("2026-09-01T00:00:00Z");
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'live')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");
  const posted: { readonly path: string; readonly body: string }[] = [];

  const transport: typeof fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json([]);
    posted.push({ path: new URL(String(input)).pathname, body: String(init?.body ?? "") });

    return Response.json({ id: "600000000000000009", channel_id: env.DISCORD_OFFICERS_CHANNEL_ID });
  };

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T03:50:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_last_pull_officers:1", transport), true);

  assert.deepEqual(posted.map((entry) => entry.path), ["/api/v10/channels/300000000000000009/messages"]);
  const body = decodeMentionBody(JSON.parse(posted[0]?.body ?? "{}"));
  assert.match(body.content, new RegExp(`^<@${lead}> Last pull window`, "u"));
  assert.deepEqual(body.allowed_mentions.users, [lead]);
});

async function queuedReminder(t: TestContext): Promise<EnvironmentFixture & { readonly job: import("../src/stores/jobs-store.ts").JobRecord }> {
  pinClock(t, "2026-12-14T01:45:00Z");
  const fixture = environment([]);
  fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status) VALUES (1, ?, ?, 'Hyjal Summit', 20, 0, 'planned')").run("2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z");
  await runEffect(fixture.env, runRaidMaintenance(fixture.env, "2026-12-14T01:30:00Z", noopTelemetry));
  const job = await runEffect(fixture.env.DB, Effect.flatMap(JobsStore, store => store.get({ member_id: "raid-automation" }, { id: "raid_reminder:1" })));
  assert.ok(job);

  return { ...fixture, job };
}

test("a raid reminder reads the raid channel, then posts once with no pings", async t => {
  const { database, env, job } = await queuedReminder(t);
  const calls: string[] = [];

  const transport: typeof fetch = async (input, init) => {
    calls.push(discordCall(input, init));

    return init?.method === "GET" ? Response.json([]) : Response.json({ id: "600000000000000001" });
  };

  assert.equal(await runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), true);
  assert.deepEqual(calls, [
    "GET /api/v10/channels/300000000000000001/messages?limit=25 Bot test-bot-token null",
    'POST /api/v10/channels/300000000000000001/messages Bot test-bot-token application/json {"content":"Raid in 30 minutes. Be at the instance, repaired and ready, by <t:1797213300:t>.<marker>","allowed_mentions":{"parse":[]}}',
  ]);
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() }, { state: "done", result_ref: "300000000000000001:600000000000000001" });
  database.close();
});

test("a raid post whose result is not stored fails the job without completing it", async t => {
  const { database, env, job } = await queuedReminder(t);

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);
    database.prepare("UPDATE jobs SET state = 'running' WHERE id = 'raid_reminder:1'").run();

    return Response.json({ id: "600000000000000001" });
  };

  await assert.rejects(runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { message: "Raid post result was not stored" });
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() }, { state: "running", result_ref: null });
  database.close();
});

test("a raid post whose receipt write fails recovers across 125 newer messages without resending", async t => {
  const { database, env, job } = await queuedReminder(t);
  const channel = env.DISCORD_RAID_CHANNEL_ID;

  const messages: { id: string; channel_id: string; author: { id: string }; content?: string | undefined }[] = [
    { id: "600000000000000000", channel_id: channel, author: { id: "900000000000000001" }, content: "prior" },
  ];

  let creates = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));

    if ((init?.method ?? "GET") === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? "25");
      const after = url.searchParams.get("after");

      const page = after !== null
        ? messages.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit).reverse()
        : [...messages].reverse().slice(0, limit);

      return Response.json(page);
    }

    creates += 1;
    const body = decodeContentBody(JSON.parse(String(init?.body)));
    const created = { id: "600000000000000001", channel_id: channel, author: { id: env.DISCORD_APPLICATION_ID }, content: body.content };
    messages.push(created);

    if (creates === 1) {
      database.prepare("UPDATE jobs SET state = 'running' WHERE id = 'raid_reminder:1'").run();
    }

    return Response.json(created);
  };

  await assert.rejects(runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()))), { message: "Raid post result was not stored" });
  assert.equal(creates, 1);

  for (let index = 0; index < 125; index += 1) {
    messages.push({ id: String(600_000_000_000_000_002n + BigInt(index)), channel_id: channel, author: { id: "900000000000000002" }, content: `noise-${index}` });
  }

  database.prepare("UPDATE jobs SET state = 'enqueued' WHERE id = 'raid_reminder:1'").run();
  await runEffect(env, processRaidJob(job, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  assert.equal(creates, 1, "paginated forward recovery finds the first message without resending");
  assert.deepEqual({ ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() }, { state: "done", result_ref: `${channel}:600000000000000001` });
  database.close();
});

function captureJobTelemetry(t: TestContext) {
  const errors: string[] = [];
  const events: { readonly name: string; readonly attributes: TelemetryAttributes }[] = [];
  const failures: { readonly area: string; readonly step: string; readonly code: string }[] = [];
  const previousError = console.error;

  console.error = (value) => { errors.push(String(value)); };

  const report = createTelemetry({
    event(name, attributes) { events.push({ name, attributes }); },
    failure(area, step, code) { failures.push({ area, step, code }); },
    step(_area, _step, run) { return run(); },
  });

  t.after(() => {
    console.error = previousError;
  });

  const clearTelemetry = (): void => {
    errors.length = 0;
    events.length = 0;
    failures.length = 0;
  };

  return { errors, events, failures, report, clearTelemetry };
}

test("raid maintenance settles expired sixth-attempt raid jobs without resending and guards live renewals", async t => {
  const actor = { member_id: "raid-automation" } as const;
  const start = Date.parse("2026-12-14T01:00:00.000Z");
  const startedAt = new Date(start).toISOString();
  const expiredAt = new Date(start + 15 * 60_000).toISOString();
  const beforeExpiry = new Date(start + 15 * 60_000 - 1_000).toISOString();
  const { errors, events, failures, report, clearTelemetry } = captureJobTelemetry(t);

  for (const state of ["running", "posting"] as const) {
    const sent: string[] = [];
    const { database, env } = environment(sent);
    const id = `raid_reminder:${state === "running" ? 1 : 2}`;

    clearTelemetry();
    seedRaid(database);
    database.prepare("UPDATE raids SET status = 'done' WHERE id = 1").run();
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'raid_reminder', '{"raid_id":1}', ?, ?, ?, ?)
    `).run(id, id, state, MAX_JOB_ATTEMPTS, startedAt, startedAt);

    await runEffect(env, runRaidMaintenance(env, beforeExpiry, report));
    assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"], state, `${state}:before`);
    assert.deepEqual(sent, [], `${state}:before`);
    assert.deepEqual(failures, [], `${state}:before`);

    await runEffect(env, runRaidMaintenance(env, expiredAt, report));
    assert.deepEqual(sent, [], `${state}:after`);
    const saved = database.prepare("SELECT state, attempts, error, finished_at FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.["state"], "failed", `${state}:after`);
    assert.equal(saved?.["attempts"], MAX_JOB_ATTEMPTS, `${state}:after`);
    assert.equal(saved?.["error"], "Job attempt limit reached", `${state}:after`);
    assert.equal(saved?.["finished_at"], expiredAt, `${state}:after`);
    assert.equal(errors.length, 1, `${state}:after`);
    assert.deepEqual(events, [{ name: "job_failed", attributes: { kind: "raid_reminder", code: "job_attempt_limit", final: true } }], `${state}:after`);
    assert.deepEqual(failures, [{ area: "queue", step: "raid_reminder", code: "job_attempt_limit" }], `${state}:after`);

    database.close();
  }

  for (const race of ["heartbeat", "start_posting", "completed", "reclaimed"] as const) {
    const sent: string[] = [];
    const { database, env } = environment(sent);
    const id = `raid_reminder:race-${race}`;
    let triggered = false;

    clearTelemetry();
    seedRaid(database);
    database.prepare("UPDATE raids SET status = 'done' WHERE id = 1").run();
    database.prepare(`
      INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
      VALUES (?, ?, 'raid_reminder', '{"raid_id":1}', 'running', ?, ?, ?)
    `).run(id, id, MAX_JOB_ATTEMPTS, startedAt, startedAt);

    const racedDb: D1Database = {
      prepare(query: string): D1PreparedStatement {
        let statement = env.DB.prepare(query);

        if (!/^\s*UPDATE\s+jobs\b/iu.test(query)) return statement;

        const wrapped: D1PreparedStatement = {
          bind(...values: D1Value[]): D1PreparedStatement {
            statement = statement.bind(...values);

            return wrapped;
          },
          async run() { return statement.run(); },
          async all<T extends object>() { return statement.all<T>(); },
          async first<T extends object>() {
            if (!triggered) {
              triggered = true;

              if (race === "heartbeat") database.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").run(expiredAt, id);
              else if (race === "start_posting") await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.startPosting(actor, { id, attempt: MAX_JOB_ATTEMPTS, now: expiredAt })));
              else if (race === "completed") await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.complete(actor, { id, attempt: MAX_JOB_ATTEMPTS, result_ref: "300000000000000004:1", now: expiredAt })));
              else await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.claim(actor, { id, now: expiredAt })));
            }

            return statement.first<T>();
          },
        };

        return wrapped;
      },
    };

    await runEffect(racedDb, runRaidMaintenance({ ...env }, expiredAt, report));
    assert.deepEqual(sent, [], race);
    const saved = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = ?").get(id);
    assert.equal(saved?.["state"], Match.value(race).pipe(
      Match.when("start_posting", () => "posting"),
      Match.when("completed", () => "done"),
      Match.orElse(() => "running"),
    ), race);
    assert.equal(saved?.["attempts"], race === "reclaimed" ? MAX_JOB_ATTEMPTS + 1 : MAX_JOB_ATTEMPTS, race);
    assert.equal(saved?.["error"], null, race);
    assert.deepEqual(errors, [], race);
    assert.deepEqual(failures, [], race);
    database.close();
  }
});

test("raid maintenance re-sends stale fifth-attempt running and posting jobs with no later delivery until the sixth attempt settles", async t => {
  const actor = { member_id: "raid-automation" } as const;
  const start = Date.parse("2026-12-14T01:00:00.000Z");
  const startedAt = new Date(start).toISOString();
  const beforeExpiry = new Date(start + DEFAULT_JOB_STALE_AFTER_MS - 1_000).toISOString();
  const expiredAt = new Date(start + DEFAULT_JOB_STALE_AFTER_MS).toISOString();
  const claimedAt = new Date(start + DEFAULT_JOB_STALE_AFTER_MS + 5_000).toISOString();
  const beforeFinalExpiry = new Date(start + 2 * DEFAULT_JOB_STALE_AFTER_MS + 4_000).toISOString();
  const finalExpiredAt = new Date(start + 2 * DEFAULT_JOB_STALE_AFTER_MS + 5_000).toISOString();
  const { errors, events, failures, report, clearTelemetry } = captureJobTelemetry(t);

  for (const state of ["running", "posting"] as const) {
    await t.test(state, async () => {
      const sent: string[] = [];
      const { database, env } = environment(sent);
      const id = `raid_reminder:fifth-${state}`;
      const prepFifthId = `prep-post:fifth-${state}`;
      const prepSixthId = `prep-post:sixth-${state}`;
      const doneId = `raid_reminder:done-${state}`;
      const failedId = `raid_reminder:failed-${state}`;

      clearTelemetry();

      try {
        seedRaid(database);
        database.prepare("UPDATE raids SET status = 'done' WHERE id = 1").run();

        const insertJob = database.prepare(`
          INSERT INTO jobs (id, job_key, kind, payload, state, attempts, created_at, updated_at)
          VALUES (?, ?, ?, '{"raid_id":1}', ?, ?, ?, ?)
        `);

        insertJob.run(id, id, "raid_reminder", state, MAX_JOB_ATTEMPTS - 1, startedAt, startedAt);
        insertJob.run(prepFifthId, prepFifthId, "preparation_post", state, MAX_JOB_ATTEMPTS - 1, startedAt, startedAt);
        insertJob.run(prepSixthId, prepSixthId, "preparation_post", state, MAX_JOB_ATTEMPTS, startedAt, startedAt);
        insertJob.run(doneId, doneId, "raid_reminder", "done", MAX_JOB_ATTEMPTS - 1, startedAt, startedAt);
        insertJob.run(failedId, failedId, "raid_reminder", "failed", MAX_JOB_ATTEMPTS - 1, startedAt, startedAt);

        await runEffect(env, runRaidMaintenance(env, beforeExpiry, report));
        assert.deepEqual(sent, [], `${state}:live-fifth-not-sent`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"], state, `${state}:live-fifth-state`);
        assert.deepEqual(events, [], `${state}:live-fifth-events`);
        assert.deepEqual(failures, [], `${state}:live-fifth-failures`);

        await runEffect(env, runRaidMaintenance(env, expiredAt, report));
        assert.deepEqual(sent, [id], `${state}:expired-fifth-resent`);
        const afterResend = database.prepare("SELECT state, attempts, error FROM jobs WHERE id = ?").get(id);
        assert.deepEqual({ ...afterResend }, { state, attempts: MAX_JOB_ATTEMPTS - 1, error: null }, `${state}:expired-fifth-row`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(prepFifthId)?.["state"], state, `${state}:prep-fifth-untouched`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(prepSixthId)?.["state"], state, `${state}:prep-sixth-untouched`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(doneId)?.["state"], "done", `${state}:done-untouched`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(failedId)?.["state"], "failed", `${state}:failed-untouched`);
        assert.deepEqual(errors, [], `${state}:expired-fifth-errors`);
        assert.deepEqual(events, [], `${state}:expired-fifth-events`);
        assert.deepEqual(failures, [], `${state}:expired-fifth-failures`);

        const claimed = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.claim(actor, { id, now: claimedAt })));
        assert.equal(claimed?.attempts, MAX_JOB_ATTEMPTS, `${state}:claimed-sixth`);

        if (state === "posting") {
          const posting = await runEffect(env.DB, Effect.flatMap(JobsStore, store => store.startPosting(actor, { id, attempt: MAX_JOB_ATTEMPTS, now: claimedAt })));
          assert.equal(posting?.state, "posting", `${state}:posting-sixth`);
        }

        await runEffect(env, runRaidMaintenance(env, beforeFinalExpiry, report));
        assert.deepEqual(sent, [id], `${state}:live-sixth-not-sent`);
        assert.equal(database.prepare("SELECT state FROM jobs WHERE id = ?").get(id)?.["state"], state, `${state}:live-sixth-state`);
        assert.deepEqual(failures, [], `${state}:live-sixth-failures`);

        await runEffect(env, runRaidMaintenance(env, finalExpiredAt, report));
        assert.deepEqual(sent, [id], `${state}:expired-sixth-not-resent`);
        const settled = database.prepare("SELECT state, attempts, error, finished_at FROM jobs WHERE id = ?").get(id);
        assert.deepEqual({ ...settled }, {
          state: "failed",
          attempts: MAX_JOB_ATTEMPTS,
          error: "Job attempt limit reached",
          finished_at: finalExpiredAt,
        }, `${state}:expired-sixth-settled`);
        assert.equal(errors.length, 1, `${state}:expired-sixth-errors`);
        assert.deepEqual(events, [{ name: "job_failed", attributes: { kind: "raid_reminder", code: "job_attempt_limit", final: true } }], `${state}:expired-sixth-events`);
        assert.deepEqual(failures, [{ area: "queue", step: "raid_reminder", code: "job_attempt_limit" }], `${state}:expired-sixth-failures`);
      } finally {
        database.close();
      }
    });
  }
});

const REVIEW = "300000000000000002";

async function dueThread(t: TestContext) {
  const { database, env } = environment([]);

  t.after(() => database.close());
  seedRaid(database);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:01:00Z", noopTelemetry));
  const thread = () => database.prepare("SELECT discord_thread FROM raids WHERE id = 1").get()?.["discord_thread"];
  const result = () => database.prepare("SELECT result_ref FROM jobs WHERE id = 'raid_thread:1'").get()?.["result_ref"];

  return { database, env, thread, result };
}

test("the raid thread job adopts a thread of the review channel only", async t => {
  pinClock(t, "2026-12-14T04:01:00Z");

  for (const [parent, expected] of [["300000000000000009", "500000000000000002"], [REVIEW, "500000000000000001"]] as const) {
    const run = await dueThread(t);

    const transport: typeof fetch = async (_input, init) => Response.json(init?.method === "GET"
      ? { threads: [{ id: "500000000000000001", name: "Other loot · raid-1", parent_id: parent }] }
      : { id: "500000000000000002", name: "Hyjal Summit loot · raid-1" });

    await runJob(run.env, "raid_thread:1", transport);
    assert.equal(run.thread(), expected);
    assert.equal(run.result(), expected);
  }
});

test("the raid thread job returns the thread that the raid stores, also when another save wins", async t => {
  pinClock(t, "2026-12-14T04:01:00Z");
  const run = await dueThread(t);

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json({ threads: [] });
    run.database.prepare("UPDATE raids SET discord_thread = '500000000000000007' WHERE id = 1").run();

    return Response.json({ id: "500000000000000008", name: "Hyjal Summit loot · raid-1" });
  };

  await runJob(run.env, "raid_thread:1", transport);
  assert.equal(run.thread(), "500000000000000007");
  assert.equal(run.result(), "500000000000000007");
});

test("a raid that is postponed after the maintenance scan stays planned", async t => {
  for (const scannedAt of ["2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z"]) {
    const { database, env } = environment([]);

    t.after(() => database.close());
    seedRaid(database);

    const postponed = {
      batch: (statements: readonly D1PreparedStatement[]) => env.DB.batch?.(statements) ?? Promise.resolve([]),
      prepare: (query: string) => {
        if (query.startsWith("UPDATE raids SET status")) database.prepare("UPDATE raids SET starts_at = '2026-12-15T02:00:00Z', ends_at = '2026-12-15T04:00:00Z' WHERE id = 1").run();

        return env.DB.prepare(query);
      },
    };

    await runEffect({ ...env, DB: postponed }, runRaidMaintenance(env, scannedAt, noopTelemetry));
    assert.equal(database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "planned", scannedAt);
  }
});

test("hold added after maintenance scan blocks transition", async t => {
  for (const scannedAt of ["2026-12-14T02:00:00Z", "2026-12-14T04:00:00Z"]) {
    const { database, env } = environment([]);

    t.after(() => database.close());
    seedRaid(database);

    const heldAfterScan = {
      batch: (statements: readonly D1PreparedStatement[]) => env.DB.batch?.(statements) ?? Promise.resolve([]),
      prepare: (query: string) => {
        if (query.startsWith("UPDATE raids SET status")) {
          database.prepare("UPDATE raids SET held_until = '2026-12-14T01:00:00Z' WHERE id = 1").run();
        }

        return env.DB.prepare(query);
      },
    };

    await runEffect({ ...env, DB: heldAfterScan }, runRaidMaintenance(env, scannedAt, noopTelemetry));
    assert.equal(database.prepare("SELECT status FROM raids WHERE id = 1").get()?.["status"], "planned", scannedAt);
  }

  pinClock(t, "2026-12-14T01:30:00Z");
  const sent: string[] = [];
  const { database, env } = environment(sent);
  t.after(() => database.close());
  seedRaid(database);

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"]);
  database.prepare("UPDATE raids SET held_until = '2026-12-14T01:50:00Z' WHERE id = 1").run();

  let posts = 0;

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);
    posts += 1;

    return Response.json({ id: "600000000000000051", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(posts, 0, "held raid sends no Discord post");
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
    { state: "created", result_ref: null },
  );

  database.prepare("UPDATE raids SET held_until = NULL WHERE id = 1").run();
  sent.length = 0;
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:35:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"], "maintenance re-enqueues after hold clears");
  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(posts, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'raid_reminder:1'").get()?.["state"], "done");
});

test("cancellation after enqueue settles silently", async t => {
  pinClock(t, "2026-12-14T04:20:00Z");
  const sent: string[] = [];
  const { database, env } = linkEnvironment(sent);
  t.after(() => database.close());
  const fake = new FakeWcl();

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:20:00Z", noopTelemetry));
  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

  let discordCalls = 0;

  const transport: typeof fetch = async () => {
    discordCalls += 1;

    return Response.json({ id: "600000000000000099" });
  };

  assert.equal(await runJob(env, "raid_thread:1", transport), true);
  assert.equal(await runJob(env, "raid_log_link:1", fake.fetch), true);
  assert.equal(discordCalls, 0);
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(
    database.prepare("SELECT id, state, result_ref FROM jobs WHERE id IN ('raid_thread:1', 'raid_log_link:1') ORDER BY id").all().map(row => ({ ...row })),
    [
      { id: "raid_log_link:1", state: "done", result_ref: "skipped:cancelled" },
      { id: "raid_thread:1", state: "done", result_ref: "skipped:cancelled" },
    ],
  );
});

test("rescheduled job waits for its new opening", async t => {
  pinClock(t, "2026-12-14T01:30:00Z");
  const sent: string[] = [];
  const { database, env } = environment(sent);
  t.after(() => database.close());
  seedRaid(database);

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"]);

  database.prepare("UPDATE raids SET starts_at = '2026-12-14T05:00:00Z', ends_at = '2026-12-14T07:00:00Z' WHERE id = 1").run();

  let posts = 0;

  const transport: typeof fetch = async (_input, init) => {
    if (init?.method === "GET") return Response.json([]);
    posts += 1;

    return Response.json({ id: "600000000000000071", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(posts, 0, "early job after reschedule sends nothing");
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
    { state: "created", result_ref: null },
  );

  sent.length = 0;
  t.mock.timers.setTime(Date.parse("2026-12-14T04:30:00Z"));
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:30:00Z", noopTelemetry));
  assert.deepEqual(sent, ["raid_reminder:1"], "maintenance re-enqueues the same job key at the new opening");

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(posts, 1);
  assert.deepEqual(
    { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
    { state: "done", result_ref: `${env.DISCORD_RAID_CHANNEL_ID}:600000000000000071` },
  );
});

test("cancellation during Discord retry or thread fallback stops writes", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");

  {
    const { database, env } = environment([]);
    t.after(() => database.close());
    seedRaid(database);
    await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:45:00Z", noopTelemetry));

    let postCalls = 0;

    const transport: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "GET") return Response.json([]);
      postCalls += 1;
      database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

      return Response.json({ retry_after: 0.01 }, { status: 429, headers: { "retry-after": "0.01" } });
    };

    assert.equal(await runJob(env, "raid_reminder:1", transport), true);
    assert.equal(postCalls, 1, "internal 429 retry must not post after cancellation");
    assert.deepEqual(
      { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_reminder:1'").get() },
      { state: "done", result_ref: "skipped:cancelled" },
    );
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'raid_reminder:1'").get()?.["n"], 0);
  }

  {
    t.mock.timers.setTime(Date.parse("2026-12-14T04:01:00Z"));
    const { database, env: baseEnv } = environment([]);
    t.after(() => database.close());
    const officers = "300000000000000003";
    const env = { ...baseEnv, DISCORD_OFFICERS_CHANNEL_ID: officers };
    seedRaid(database);
    await runEffect(env, runRaidMaintenance(env, "2026-12-14T04:01:00Z", noopTelemetry));

    const threadChannels: string[] = [];

    const transport: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;

      if (path.endsWith("/threads/active")) return Response.json({ threads: [] });
      const channel = path.split("/")[4] ?? "";
      threadChannels.push(channel);
      database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = 1").run();

      return Response.json({ code: 10003, message: "Unknown Channel" }, { status: 404 });
    };

    assert.equal(await runJob(env, "raid_thread:1", transport), true);
    assert.deepEqual(threadChannels, [env.DISCORD_REVIEW_CHANNEL_ID], "thread fallback must not post after cancellation");
    assert.equal(database.prepare("SELECT discord_thread FROM raids WHERE id = 1").get()?.["discord_thread"], null);
    assert.deepEqual(
      { ...database.prepare("SELECT state, result_ref FROM jobs WHERE id = 'raid_thread:1'").get() },
      { state: "done", result_ref: "skipped:cancelled" },
    );
  }
});

test("repeated held or early deliveries do not consume the attempt limit", async t => {
  pinClock(t, "2026-12-14T01:30:00Z");
  const sent: string[] = [];
  const { database, env } = environment(sent);
  t.after(() => database.close());
  seedRaid(database);

  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));
  database.prepare("UPDATE raids SET held_until = '2026-12-14T01:55:00Z' WHERE id = 1").run();

  let posts = 0;

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") return Response.json([]);
    posts += 1;

    return Response.json({ id: "600000000000000077", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  for (let round = 0; round < MAX_JOB_ATTEMPTS + 1; round += 1) {
    assert.equal(await runJob(env, "raid_reminder:1", transport), true);
    const row = database.prepare("SELECT state, attempts FROM jobs WHERE id = 'raid_reminder:1'").get();
    assert.equal(row?.["state"], "created");
    assert.equal(row?.["attempts"], 0, `held round ${round + 1} must restore attempt allowance`);
  }

  assert.equal(posts, 0);
  database.prepare("UPDATE raids SET held_until = NULL WHERE id = 1").run();
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:40:00Z", noopTelemetry));
  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(posts, 1);
  assert.equal(database.prepare("SELECT state FROM jobs WHERE id = 'raid_reminder:1'").get()?.["state"], "done");
});

test("schedule change during history read uses fresh message times", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");
  const { database, env } = environment([]);
  t.after(() => database.close());
  seedRaid(database);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));

  let postedBody = "";

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") {
      database.prepare("UPDATE raids SET starts_at = '2026-12-14T02:10:00Z', ends_at = '2026-12-14T04:10:00Z' WHERE id = 1").run();

      return Response.json([]);
    }

    postedBody = String(init?.body ?? "");

    return Response.json({ id: "600000000000000078", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  const content = decodePostedPayload(JSON.parse(postedBody)).content?.replace(/ \u2060[\u200B\u200C]{64}$/u, "") ?? "";
  assert.equal(content, `Raid in 30 minutes. Be at the instance, repaired and ready, by <t:${Date.parse("2026-12-14T02:05:00Z") / 1_000}:t>.`);
});

test("schedule change during Discord 429 retry rebuilds fresh message times", async t => {
  pinClock(t, "2026-12-14T01:45:00Z");
  const { database, env } = environment([]);
  t.after(() => database.close());
  seedRaid(database);
  await runEffect(env, runRaidMaintenance(env, "2026-12-14T01:30:00Z", noopTelemetry));

  const postedBodies: string[] = [];

  const transport: typeof fetch = async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") return Response.json([]);
    postedBodies.push(String(init?.body ?? ""));

    if (postedBodies.length === 1) {
      database.prepare("UPDATE raids SET starts_at = '2026-12-14T02:10:00Z', ends_at = '2026-12-14T04:10:00Z' WHERE id = 1").run();

      return Response.json({ retry_after: 0.01 }, { status: 429, headers: { "retry-after": "0.01" } });
    }

    return Response.json({ id: "600000000000000079", channel_id: env.DISCORD_RAID_CHANNEL_ID });
  };

  assert.equal(await runJob(env, "raid_reminder:1", transport), true);
  assert.equal(postedBodies.length, 2);
  const retryContent = decodePostedPayload(JSON.parse(postedBodies[1] ?? "{}")).content?.replace(/ \u2060[\u200B\u200C]{64}$/u, "") ?? "";
  assert.equal(retryContent, `Raid in 30 minutes. Be at the instance, repaired and ready, by <t:${Date.parse("2026-12-14T02:05:00Z") / 1_000}:t>.`);
});
