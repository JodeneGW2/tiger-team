import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { signRunToken } from "@tiger/core/run-token";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { signCommandId, type CommandContext, type CommandInput } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { handleGearCommand, processGearCommandJob, type GearCommandEnv, type GearContext } from "../src/gear-commands.ts";
import { createInteractionSigner, run as runEffect, runPrepared } from "./run-effect.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { handleLegendaryCommand, prepareLegendaryComponent } from "../src/legendary-commands.ts";
import { sendLegendaryNotices } from "../src/legendary-ops.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import * as Effect from "effect/Effect";
import { D1Failed } from "../src/stores/d1.ts";
import type { JobRecord } from "../src/stores/jobs-store.ts";
import { LootRecordsStore } from "../src/stores/loot-records-store.ts";
import { closedSeasonPrecursors, legendaryCopyDecisions, legendaryIngestPlan, legendaryRaidSnapshot, replayLegendaryRaid } from "../src/domain/legendary-reconciliation.ts";
import { legendaryUploadCharacters, readLegendaryEvidence } from "../src/domain/legendary-evidence.ts";
import { raidCrewOf, raidSnapshot, takeRaidSnapshots } from "../src/domain/raid-snapshot.ts";
import { readLegendaryBoard } from "../src/domain/legendary-actions.ts";
import { readMemberStanding } from "../src/domain/quartermaster.ts";
import { type ChainSnapshot, freezeLegendaryChains } from "../src/domain/legendary-snapshot.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { openFixture, SETTLE, UPLOAD } from "./core/addon-fixture.ts";
import { MEMBER_ROLE_SETTINGS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-09-10T12:00:00.000Z";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000001";

const LOOT_CHANNEL_ID = "300000000000000009";

const FORM_SECRET = "synthetic-batch-ql-runtime-secret-32";

const decodeToolReply = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }));

function makeCommand(
  name: string,
  path: readonly string[],
  actorId: string,
  options: Readonly<Record<string, string | number | boolean>> = {},
  id = `cmd-${name}-${path.join("-")}`,
): CommandInput {
  return {
    id,
    name,
    path,
    actorId,
    token: "tok",
    channelId: CHANNEL_ID,
    values: new Map(Object.entries(options)),
    users: {},
  };
}

function makeEnv(base: ReturnType<typeof patchbotFixture>, sent: string[]): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    AH_FILES: new MemoryAuctionBucket(),
    ...base.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_LOOT_STANDINGS_CHANNEL_ID: LOOT_CHANNEL_ID,
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
    DISCORD_PUBLIC_KEY: "local-public-key",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_CLIENT_SECRET: "local-client-secret",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: "300000000000000001",
    DISCORD_APPLY_CHANNEL_ID: "300000000000000002",
    DISCORD_TRIAL_ROLE_ID: "300000000000000003",
    DISCORD_RAID_CHANNEL_ID: "300000000000000004",
    DISCORD_REVIEW_CHANNEL_ID: "300000000000000005",
    FILES: { async get() { return null; } },
    FORM_SECRET,
    AGENT_RUN_TOKEN_SECRET: FORM_SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: CHANNEL_ID,
    JOBS: { async send(job) { sent.push(job.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { throw new Error("Runtime scope test must not call AI"); } },
    AI_GATEWAY_NAME: "local",
    AI_REVIEW_MODEL: "local",
  };
}

function stripPrecursorSeasons(snapshot: ChainSnapshot): ChainSnapshot {
  const { precursor_seasons: _omitted, ...rest } = snapshot;

  return rest;
}

function seedLegendaryChain(fixture: Awaited<ReturnType<typeof openFixture>>) {
  fixture.database.prepare(
    "INSERT INTO qm_chain_versions (chain_id, version, active, classes, roles, components, by, reason, at, effective_at) VALUES (1, 1, 1, '[\"PRIEST\"]', '[\"healer\"]', '[]', 'gm', 'Launch', '2026-09-01T00:00:00Z', '2026-09-04T00:00:00Z')",
  ).run();
  fixture.database.prepare(
    "INSERT INTO qm_chain_activation (chain_id, by, at, game_evidence) VALUES (1, 'gm', '2026-09-05T00:00:00Z', '{\"F1\":\"ok\"}')",
  ).run();
}

test("Batch QL early returns skip the runtime and invalid store reads issue no queries", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(() => {
    base.close();
    fixture.database.close();
  });

  seedLegendaryChain(fixture);
  await runEffect(fixture.d1, takeRaidSnapshots("2026-09-18T16:40:00.000Z"));
  const snap = await runEffect(fixture.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z"));
  const frozen = snap?.legendary;

  assert.ok(frozen !== undefined);

  const env: Env = { ...makeEnv(base, sent), DB: fixture.d1 };

  const cmdCtx: CommandContext = {
    env,
    now: NOW,
    transport: withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), createDiscordGlobalLimit()),
    context: { waitUntil() {} },
  };

  const gearCtx: GearContext = cmdCtx;

  const unrelatedJob: JobRecord = {
    id: "other-job-1",
    job_key: "other-job-1",
    kind: "raid_command_post",
    payload: "{}",
    state: "created",
    attempts: 0,
    lease: 0,
    created_at: NOW,
    updated_at: NOW,
    result_ref: null,
    error: null,
    finished_at: null,
  };

  const tracker = trackAllStores(t);
  const zeroDb = countD1(fixture.d1);

  for (const [label, opens, check] of [
    ["handleGearCommand unknown name", 0, async () => {
      const program = handleGearCommand(makeCommand("other", ["other"], "m1"), gearCtx);
      assert.equal(Exit.isExit(program), true);
      const measured = await zeroDb.measure(() => runEffect(zeroDb, program));
      assert.equal(measured.value, null);
      assert.deepEqual(measured.counts, { statements: 0, batches: 0 });
    }],
    ["handleGearCommand unknown gear sub", 0, async () => {
      const program = handleGearCommand(makeCommand("gear", ["gear", "nope"], "m1"), gearCtx);
      assert.equal(Exit.isExit(program), true);
      assert.deepEqual((await zeroDb.measure(() => runEffect(zeroDb, program))).counts, { statements: 0, batches: 0 });
    }],
    ["handleGearCommand unknown loot sub", 0, async () => {
      const program = handleGearCommand(makeCommand("loot", ["loot", "nope"], "m1"), gearCtx);
      assert.equal(Exit.isExit(program), true);
      assert.deepEqual((await zeroDb.measure(() => runEffect(zeroDb, program))).counts, { statements: 0, batches: 0 });
    }],
    ["handleGearCommand /loot record missing opts", 0, async () => {
      const program = handleGearCommand(makeCommand("loot", ["loot", "record"], "officer"), gearCtx);
      assert.equal(Exit.isExit(program), true);
      assert.deepEqual((await zeroDb.measure(() => runEffect(zeroDb, program))).counts, { statements: 0, batches: 0 });
    }],
    ["processGearCommandJob unrelated kind", 0, async () => {
      const program = processGearCommandJob(unrelatedJob, env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
      assert.equal(Exit.isExit(program), true);
      const measured = await zeroDb.measure(() => runEffect(zeroDb, program));
      assert.equal(measured.value, false);
      assert.deepEqual(measured.counts, { statements: 0, batches: 0 });
    }],
    ["readMemberLootIncidents empty actor", 1, async () => {
      zeroDb.reset();
      await assert.rejects(() => runEffect(zeroDb, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "" }, 10))));
      assert.deepEqual(zeroDb.counts(), { statements: 0, batches: 0 });
    }],
    ["readMemberLootIncidents bad limit", 1, async () => {
      zeroDb.reset();
      await assert.rejects(() => runEffect(zeroDb, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "m1" }, 0))));
      assert.deepEqual(zeroDb.counts(), { statements: 0, batches: 0 });
    }],
  ] as const) {
    tracker.reset();
    await check();
    tracker.assertOpens(opens, label);
  }

  const zeroOpenCases: ReadonlyArray<readonly [string, () => Promise<void>]> = [
    ["handleLootCommand unknown name", async () => { const exit = await prepareLootCommand(makeCommand("other", ["other"], "m1"), cmdCtx); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === null, true); }],
    ["handleLegendaryCommand unknown name", async () => { const exit = handleLegendaryCommand(makeCommand("other", ["other"], "m1"), { env, now: NOW }); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === null, true); }],
    ["handleLegendaryCommand unknown sub", async () => { const exit = handleLegendaryCommand(makeCommand("legendary", ["legendary", "nope"], "m1"), { env, now: NOW }); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === null, true); }],
    ["handleLegendaryComponent bad customId", async () => { const exit = await prepareLegendaryComponent({ id: "c1", type: 3, token: "tok", customId: "bad", actorId: "m1", channelId: CHANNEL_ID, messageId: "msg-1", values: new Map(), selectedValues: [] }, { env, now: NOW }); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === null, true); }],
    ["readMemberStanding empty actor", async () => {
      const exit = readMemberStanding({ member_id: "  " }, NOW);

      assert.equal(Exit.isExit(exit) && Exit.isFailure(exit), true);

      if (Exit.isExit(exit) && Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause);
        assert.equal(Option.isSome(error), true);

        if (Option.isSome(error)) {
          assert.ok(error.value instanceof D1Failed);
          assert.equal(error.value.operation, "quartermaster.readMemberStanding");
          assert.ok(error.value.cause instanceof Error);
          assert.equal(error.value.cause.message, "actor must be identified");
        }
      }
    }],
    ["readMemberStanding invalid now", async () => {
      const exit = readMemberStanding({ member_id: "m1" }, "not-a-date");

      assert.equal(Exit.isExit(exit) && Exit.isFailure(exit), true);

      if (Exit.isExit(exit) && Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause);
        assert.equal(Option.isSome(error), true);

        if (Option.isSome(error)) {
          assert.ok(error.value instanceof D1Failed);
          assert.equal(error.value.operation, "quartermaster.readMemberStanding");
          assert.ok(error.value.cause instanceof Error);
          assert.equal(error.value.cause.message, "now must be an ISO timestamp");
        }
      }
    }],
    ["raidCrewOf title", async () => { const exit = raidCrewOf(1, "Onyx MC"); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === "onyx", true); }],
    ["raidSnapshot early", async () => { const exit = raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T15:00:00Z"); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit) && exit.value === null, true); }],
    ["closedSeasonPrecursors frozen", async () => { const exit = closedSeasonPrecursors(1, frozen); assert.equal(Exit.isExit(exit) && Exit.isSuccess(exit), true); }],
  ];

  for (const [label, run] of zeroOpenCases) {
    tracker.reset();
    await run();
    tracker.assertOpens(0, label);
  }
});

test("Batch QL commands, /loot record with raid selector, notices, and standalone calls open one runtime", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(() => {
    base.close();
    fixture.database.close();
  });

  seedLegendaryChain(fixture);
  fixture.database.prepare(
    "INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')",
  ).run();
  fixture.database.prepare("UPDATE raids SET discord_thread = 'thread-1', status = 'done' WHERE id = 1").run();

  const env: Env = { ...makeEnv(base, sent), DB: fixture.d1 };

  const cmdCtx: CommandContext = {
    env,
    now: NOW,
    transport: withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), createDiscordGlobalLimit()),
    context: { waitUntil() {} },
  };

  const gearCtx: GearContext = cmdCtx;

  const recorded = await runEffect(env, handleGearCommand(
    makeCommand("loot", ["loot", "record"], "officer", { raid: "1", member: "m1", item: "Blade", boss: "BossOne", reason: "Need" }, "int-rec-1"),
    { ...gearCtx, now: "2026-09-19T06:00:00.000Z" },
  ));

  assert.ok(recorded !== null && (await recorded.text()).includes("Loot saved."));
  assert.equal(sent.includes("gear-loot-review:int-rec-1"), true);

  const signer = await createInteractionSigner("https://scheduled.test");
  const signedEnv: Env = { ...env, DISCORD_PUBLIC_KEY: signer.publicKey };
  const slashRaider = "400000000000000011";
  const slashOfficer = "400000000000000012";
  fixture.database.prepare("INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider Snow', 'raider', '[]', '2026-01-01T00:00:00Z'), (?, 'Officer Snow', 'officer', '[\"loot\"]', '2026-01-01T00:00:00Z')").run(slashRaider, slashOfficer);
  let slashSeq = 0;

  const invokeLootSlash = async (
    path: readonly [string, string] | readonly [string, string, string],
    actorId: string,
    options: ReadonlyArray<{ readonly name: string; readonly type: number; readonly value: string }> = [],
  ) => {
    slashSeq += 1;

    const data = path.length === 3
      ? { name: path[0], options: [{ name: path[1], type: 2, options: [{ name: path[2], type: 1, options }] }] }
      : { name: path[0], options: [{ name: path[1], type: 1, options }] };

    const req = await signer.sign({
      id: `8200000000000000${String(slashSeq).padStart(2, "0")}`,
      type: 2,
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: CHANNEL_ID,
      token: "tok",
      member: { user: { id: actorId } },
      data,
    });

    const tasks: Promise<unknown>[] = [];
    const res = await handleRequest(req, signedEnv, { waitUntil(task) { tasks.push(task); } }, undefined, async () => new Response("ok", { status: 200 }), () => new Date(NOW));
    await Promise.all(tasks);
    assert.equal(res.status, 200);
  };

  const oneOpenCases: ReadonlyArray<readonly [string, () => Promise<void>]> = [
    ["handleGearCommand /gear bis", async () => { await runEffect(env, handleGearCommand(makeCommand("gear", ["gear", "bis"], "m1"), gearCtx)); }],
    ["handleLootCommand /loot me", async () => { await invokeLootSlash(["loot", "me"], slashRaider); }],
    ["handleLootCommand /officer loot season show", async () => { await invokeLootSlash(["officer", "loot", "season"], slashRaider, [{ name: "show", type: 3, value: "prized" }]); }],
    ["handleLootCommand /officer loot season denied raider", async () => { await invokeLootSlash(["officer", "loot", "season"], slashRaider, [{ name: "name", type: 3, value: "S2" }]); }],
    ["handleLootCommand /loot prized", async () => { await invokeLootSlash(["loot", "prized"], slashRaider); }],
    ["handleLootCommand /loot item", async () => { await invokeLootSlash(["loot", "item"], slashRaider, [{ name: "item", type: 3, value: "Crown" }]); }],
    ["handleLootCommand /loot why", async () => { await invokeLootSlash(["loot", "why"], slashRaider, [{ name: "item", type: 3, value: "Crown" }]); }],
    ["handleLootCommand /officer loot prized add", async () => { await invokeLootSlash(["officer", "loot", "prized"], slashOfficer, [{ name: "item", type: 3, value: "Crown" }, { name: "list", type: 3, value: "add" }]); }],
    ["handleLegendaryCommand list", async () => { await runEffect(env, handleLegendaryCommand(makeCommand("legendary", ["legendary", "list"], "m1"), { env, now: SETTLE })); }],
    ["handleLegendaryCommand member status", async () => { await runEffect(env, handleLegendaryCommand(makeCommand("legendary", ["legendary", "member"], "m1", { action: "status" }), { env, now: SETTLE })); }],
    ["handleLegendaryCommand officer invite + DM", async () => { await runEffect(env, handleLegendaryCommand(makeCommand("legendary", ["legendary", "officer"], "gm", { action: "invite", member: "m2", reason: "Good" }, "leg-inv-1"), { env, now: SETTLE })); }],
    ["handleLegendaryCommand officer denied raider", async () => { await runEffect(env, handleLegendaryCommand(makeCommand("legendary", ["legendary", "officer"], "m1", { action: "invite", member: "m2", reason: "No" }, "leg-inv-deny"), { env, now: SETTLE })); }],
    ["handleLegendaryCommand officer check + notice + DMs", async () => { await runEffect(env, handleLegendaryCommand(makeCommand("legendary", ["legendary", "officer"], "gm", { action: "check" }, "leg-chk-1"), { env, now: SETTLE })); }],
    ["sendLegendaryNotices dm + post + notice", async () => {
      await runEffect(env, sendLegendaryNotices(env, {
        text: "all",
        dm: { memberId: "m1", text: "dm", button: "invite", id: 99 },
        post: "post body",
        notice: { id: 1, text: "notice body", users: ["m1", "m2"] },
      }, "k-all", SETTLE));
    }],
    ["handleLegendaryComponent signed invite", async () => {
      const customId = await signCommandId("legend", "invite", "1", FORM_SECRET);
      await runPrepared(env, prepareLegendaryComponent({ id: "comp-1", type: 3, token: "tok", customId, actorId: "m2", channelId: CHANNEL_ID, messageId: "msg-2", values: new Map(), selectedValues: [] }, { env, now: SETTLE }));
    }],
    ["readMemberStanding", async () => { await runEffect(fixture.d1, readMemberStanding({ member_id: "m1" }, SETTLE)); }],
    ["readMemberLootIncidents", async () => { await runEffect(fixture.d1, Effect.flatMap(LootRecordsStore, store => store.readMemberLootIncidents({ member_id: "m1" }, 10))); }],
    ["raidCrewOf query", async () => { await runEffect(fixture.d1, raidCrewOf(1, "MC")); }],
    ["takeRaidSnapshots", async () => { await runEffect(fixture.d1, takeRaidSnapshots("2026-09-18T16:40:00.000Z")); }],
    ["freezeLegendaryChains", async () => { await runEffect(fixture.d1, freezeLegendaryChains(1, "2026-09-18T16:30:00.000Z", "2026-09-18T16:40:00.000Z", new Map())); }],
    ["legendaryUploadCharacters", async () => { await runEffect(fixture.d1, legendaryUploadCharacters()); }],
    ["legendaryRaidSnapshot", async () => { await runEffect(fixture.d1, legendaryRaidSnapshot(1)); }],
    ["replayLegendaryRaid", async () => { await runEffect(fixture.d1, replayLegendaryRaid(1, UPLOAD)); }],
    ["legendaryCopyDecisions", async () => { await runEffect(fixture.d1, legendaryCopyDecisions(1)); }],
    ["readLegendaryBoard", async () => { await runEffect(fixture.d1, readLegendaryBoard("taldramir", 1, SETTLE)); }],
  ];

  const tracker = trackAllStores(t);

  for (const [label, run] of oneOpenCases) {
    tracker.reset();
    await run();
    tracker.assertOpens(1, label);
  }

  const snap = await runEffect(fixture.d1, raidSnapshot({ id: 1, startsAt: "2026-09-18T17:00:00Z" }, "2026-09-18T16:45:00.000Z"));
  const legendary = snap?.legendary;

  assert.ok(legendary !== undefined);

  for (const [label, run] of [
    ["readLegendaryEvidence", async () => { await runEffect(fixture.d1, readLegendaryEvidence(1, legendary)); }],
    ["closedSeasonPrecursors live", async () => { await runEffect(fixture.d1, closedSeasonPrecursors(1, stripPrecursorSeasons(legendary))); }],
    ["legendaryIngestPlan", async () => { await runEffect(fixture.d1, legendaryIngestPlan(1, legendary, UPLOAD)); }],
  ] as const) {
    tracker.reset();
    await run();
    tracker.assertOpens(1, label);
  }
});

test("handleRequest agent tools reuse one request runtime for Batch QL stores", async t => {
  const fixture = await openFixture();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(() => {
    base.close();
    fixture.database.close();
  });

  seedLegendaryChain(fixture);
  fixture.database.prepare(
    "INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')",
  ).run();

  const requesterId = "500000000000000001";
  const targetId = "500000000000000002";
  const runId = "710000000000000099";
  const leaseUntil = new Date(Date.parse(SETTLE) + 3_600_000).toISOString();
  fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'GM Tool', 'gm', '[]', '2026-01-01T00:00:00Z')").run(requesterId);
  fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Sage Brook', 'raider', '[]', '2026-01-02T00:00:00Z')").run(targetId);
  fixture.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (50, ?, 'Sage', 'Brook', 'PRIEST', 'Holy', 'healer', 1)").run(targetId);
  fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (2, '2026-09-10T17:00:00Z', '2026-09-10T19:00:00Z', 'Raid', 'Settled Raid', 10, 0, 'done', '700000000000000002')").run();
  fixture.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (2, 'BossOne', 1, 'killed')").run();
  fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, updated_at, upload_generation) VALUES (2, 'settled', '2026-09-10T19:10:00Z', '2026-09-10T19:10:00Z', 1)").run();
  fixture.database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'GM', ?, 'check', ?, '2026-09-18')").run(runId, requesterId, CHANNEL_ID, SETTLE);
  fixture.database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k-ql', 'running', 'w1', ?, ?)").run(runId, leaseUntil, SETTLE);
  const token = await signRunToken(FORM_SECRET, { v: 1, run: runId, requester: requesterId, channel: CHANNEL_ID, guild: GUILD_ID, dm: true, exp: Date.parse(SETTLE) + 3_600_000 });

  const env: Env = { ...makeEnv(base, sent), DB: fixture.d1, DISCORD_LOOT_STANDINGS_CHANNEL_ID: "" };
  const clock = () => new Date(SETTLE);

  const transport: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (url.endsWith(`/guilds/${GUILD_ID}`)) return Response.json({ id: GUILD_ID, owner_id: requesterId });

    if (url.includes(`/guilds/${GUILD_ID}/members/`)) {
      return Response.json({ user: { id: requesterId, username: "GM" }, roles: [PROD_VARS.DISCORD_GM_ROLE_ID] });
    }

    if (url.endsWith(`/channels/${CHANNEL_ID}`)) {
      return Response.json({
        id: CHANNEL_ID,
        guild_id: GUILD_ID,
        type: 0,
        name: "officers",
        permission_overwrites: [
          { id: GUILD_ID, type: 0, allow: "0", deny: String(1n << 10n) },
          { id: PROD_VARS.DISCORD_GM_ROLE_ID, type: 0, allow: String(1n << 10n), deny: "0" },
        ],
      });
    }

    if (method === "GET" && url.includes("/messages")) return Response.json([]);

    return Response.json({ id: "700000000000000001" });
  };

  for (const entry of [
    ["read", "my_loot", {}, undefined],
    ["read", "loot_item", { item: "Crown" }, undefined],
    ["read", "loot_standings", {}, undefined],
    ["read", "bis_list", {}, undefined],
    ["read", "legendary_chains", {}, undefined],
    ["read", "loot_incidents", {}, undefined],
    ["write", "my_legendary", { action: "status" }, undefined],
    ["write", "manage_loot_incident", { action: "record", kind: "wrong_delivery", raid: 1, item: "Blade", summary: "oops" }, undefined],
    ["write", "record_loot_award", { raid: 2, memberId: targetId, item: "Blade", boss: "BossOne", reason: "Need" }, "Saved."],
    ["write", "manage_legendary_chain", { action: "invite", memberId: targetId, reason: "Good" }, "saved the invitation"],
  ] as const) {
    const [family, tool, args, expectedText] = entry;

    const request = new Request(`https://example.test/agent-tools/${family}/${tool}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ callId: `call-${tool}`, arguments: JSON.stringify(args) }),
    });

    const response = await handleRequest(request, env, { waitUntil() {} }, undefined, transport, clock);
    const bodyText = await response.text();
    assert.equal(response.status, 200, `${tool} returned HTTP ${response.status}: ${bodyText}`);
    const reply = decodeToolReply(JSON.parse(bodyText));
    assert.ok(reply.text.length > 0, `agent tool ${tool} returned empty text`);

    if (expectedText !== undefined) {
      assert.equal(reply.isError, false, `agent tool ${tool} returned isError=true: ${reply.text}`);
      const payload: object = JSON.parse(reply.text);

      assert.equal(Object.hasOwn(payload, "error"), false, `agent tool ${tool} returned error payload: ${reply.text}`);
      assert.ok(reply.text.includes(expectedText), `agent tool ${tool} missing ${expectedText}: ${reply.text}`);
    }
  }
});

test("consumeJobs shares one runtime for a due gear review delivery job", async t => {
  const { database, d1 } = openMigratedDatabase();
  const base = patchbotFixture();
  const sent: string[] = [];

  t.after(() => {
    base.close();
    database.close();
  });

  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('officer', 'Officer', 'officer', '["loot"]', '2026-01-01T00:00:00Z'),
    ('m1', 'Member One', 'raider', '[]', '2026-01-02T00:00:00Z')`).run();
  database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'm1', 'Alder', 'Stone', 'PRIEST', 'Holy', 'healer', 1)`).run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (1, '2026-09-05T17:00:00Z', '2026-09-05T19:00:00Z', 'Raid', 'Raid One', 10, 0, 'done', 'thread-1')").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')").run();

  const env: Env = { ...makeEnv(base, sent), DB: d1 };
  const gearEnv: GearCommandEnv = env;

  const recorded = await runEffect(env, handleGearCommand(
    makeCommand("loot", ["loot", "record"], "officer", { raid: "1", member: "m1", item: "Blade", boss: "BossOne", reason: "Need" }, "int-jobs-1"),
    { env: gearEnv, now: NOW, transport: withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), createDiscordGlobalLimit()), context: { waitUntil() {} } },
  ));

  assert.ok(recorded !== null && (await recorded.text()).includes("Loot saved."));

  const acked: string[] = [];

  await consumeJobs({
    messages: [
      { body: { id: "gear-loot-review:int-jobs-1" }, ack() { acked.push("review"); }, retry() {} },
    ],
  }, env, async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (method === "GET") return Response.json([]);

    return Response.json({ id: "700000000000000001", channel_id: "thread-1", content: "" }, { status: 200 });
  });

  assert.deepEqual(acked, ["review"]);
});

test("worker.scheduled shares one tick runtime for due gear command maintenance", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    at.close();
  });

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});

  const tickIso = "2026-10-03T16:40:00.000Z";
  const tickMs = Date.parse(tickIso);
  at.database.prepare(`INSERT OR IGNORE INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('ql-officer', 'Officer', 'officer', '["loot"]', '2026-01-01T00:00:00Z'),
    ('ql-m1', 'Member One', 'raider', '[]', '2026-01-02T00:00:00Z')`).run();
  at.database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'ql-m1', 'Alder', 'Stone', 'PRIEST', 'Holy', 'healer', 1)`).run();
  at.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status, discord_thread) VALUES (1, '2026-10-01T17:00:00Z', '2026-10-01T19:00:00Z', 'Raid', 'Raid One', 10, 0, 'done', 'thread-1')").run();
  at.database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'BossOne', 1, 'killed')").run();

  const sent: string[] = [];
  const env = makeEnv(at, sent);

  const recorded = await runEffect(env, handleGearCommand(
    makeCommand("loot", ["loot", "record"], "ql-officer", { raid: "1", member: "ql-m1", item: "Blade", boss: "BossOne", reason: "Need" }, "int-tick-1"),
    { env, now: "2026-10-02T12:00:00.000Z", transport: withDiscordGlobalLimit(async () => new Response("ok", { status: 200 }), createDiscordGlobalLimit()), context: { waitUntil() {} } },
  ));

  assert.ok(recorded !== null && (await recorded.text()).includes("Loot saved."));
  at.database.prepare("UPDATE jobs SET state = 'done', updated_at = ? WHERE id = ?").run("2026-10-02T12:01:00.000Z", "gear-loot-review:int-tick-1");
  sent.length = 0;

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: at.transport } });
  await worker.scheduled({ scheduledTime: tickMs }, env);

  assert.equal(
    at.database.prepare("SELECT state FROM jobs WHERE id = ?").get("gear-loot-review:int-tick-1")?.["state"],
    "enqueued",
    "scheduled tick must reopen and re-enqueue the pending done gear review job",
  );
  assert.equal(sent.includes("gear-loot-review:int-tick-1"), true, "scheduled tick must send the reopened gear review job");
});
