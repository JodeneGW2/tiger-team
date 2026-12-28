import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { signRunToken } from "@tiger/core/run-token";
import { PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { buildStrategyReply, handleStrategiesRequest } from "../src/addon-strategies.ts";
import { processStrategyEdits } from "../src/addon-strategy-edits.ts";
import { prepareBossStrategyComponent } from "../src/boss-strategy-commands.ts";
import { signCommandId, type CommandComponentInput, type CommandContext, type CommandInput } from "../src/command-context.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { decodeEventInput, type GuildEvent } from "../src/events-domain.ts";
import worker, { consumeJobs, handleRequest, type Env } from "../src/index.ts";
import { approvePrepDraft, canDecidePrepDraft, discardPrepDraft, readPrepDraft, recoverPrepDraftApprovals, savePrepDraftEdit } from "../src/prep-draft-approval.ts";
import { raidCheckReport } from "../src/raid-check.ts";
import { handleRaidCommand, prepareRaidCommandComponent, processRaidCommandJob, runRaidCommandMaintenance } from "../src/raid-commands.ts";
import { processRaidJob, runRaidMaintenance } from "../src/raid-jobs.ts";
import { rosterReminderCurrent, runRosterReminders } from "../src/roster-reminders.ts";
import { queueChannelMessage as queueChannelMessageEffect, queueChannelMessage } from "../src/raid-post-queue.ts";
import { recordCalendarReceipt } from "../src/roster-sync.ts";
import { prepareNudgeComponent, runSignupReminders } from "../src/signup-reminders.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { buildRosterProposal, confirmRosterProposal, createProposalAction, createRaid, resolveCommandRaids, setSignupGroups, signup } from "../src/domain/raid-commands.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createInteractionSigner, run, run as runTestEffect, runPrepared } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { noopTelemetry } from "@tiger/core/telemetry";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const RAID_CHANNEL = "300000000000000001";

const REVIEW_CHANNEL = "300000000000000002";

const OFFICERS_CHANNEL = "300000000000000003";

const SIGNUPS_CHANNEL = "300000000000000004";

const THREAD_ID = "400000000000000001";

const LEAD_ID = "500000000000000001";

const RAIDER_ID = "500000000000000002";

const FORM_SECRET = "synthetic-raid-runtime-scope-secret-32";

const NOW = "2099-12-14T01:30:00.000Z";

const START = "2099-12-14T02:00:00.000Z";

const END = "2099-12-14T04:00:00.000Z";

const START_TWO = "2099-12-18T02:00:00.000Z";

const END_TWO = "2099-12-18T04:00:00.000Z";

const CUTOFF = "2099-12-14T01:00:00.000Z";

const EXPIRES = "2099-12-15T00:00:00.000Z";

const STRATEGY = {
  v: 1 as const,
  boss: "Attumen",
  phases: [{ name: "P1", lines: ["Stack"] }],
  cooldowns: [],
  pull_check: { buffs: [], consumables: [], resistances: [] },
};

const OFFICER_ROLE_ID = "100000000000000010";

function makeTransport(patches?: string[]): typeof fetch {
  let seq = 700_000_000_000_000_000n;

  const officerOverwrites = [
    { id: GUILD_ID, type: 0, allow: "0", deny: String(1n << 10n) },
    { id: OFFICER_ROLE_ID, type: 0, allow: String(1n << 10n), deny: "0" },
  ];

  const channels = [
    { id: RAID_CHANNEL, guild_id: GUILD_ID, type: 0, name: "raid", permission_overwrites: [] },
    { id: OFFICERS_CHANNEL, guild_id: GUILD_ID, type: 0, name: "officers", permission_overwrites: officerOverwrites },
  ];

  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const channelId = /\/channels\/([^/]+)/u.exec(url)?.[1] ?? RAID_CHANNEL;

    if (url.endsWith(`/guilds/${GUILD_ID}`)) return Response.json({ id: GUILD_ID, owner_id: LEAD_ID });

    if (url.includes(`/guilds/${GUILD_ID}/members/`)) {
      const memberId = url.split("/").pop() ?? LEAD_ID;

      return Response.json({ user: { id: memberId, username: memberId === LEAD_ID ? "Lead" : "Raider" }, roles: memberId === LEAD_ID ? [OFFICER_ROLE_ID] : [] });
    }

    if (url.endsWith("/roles")) return Response.json([{ id: GUILD_ID, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n)) }, { id: OFFICER_ROLE_ID, permissions: "0" }]);

    if (url.endsWith(`/guilds/${GUILD_ID}/channels`)) return Response.json(channels);

    if (url.endsWith("/threads/active")) return Response.json({ threads: [] });

    if (url.endsWith("/threads") && method === "POST") return Response.json({ id: THREAD_ID, name: "Hyjal review · raid-1" });

    if (url.includes("/channels/") && method === "GET" && !url.includes("/messages")) {
      const found = channels.find(channel => channel.id === channelId);

      return Response.json(found ?? { id: channelId, guild_id: GUILD_ID, type: 0, permission_overwrites: [] });
    }

    if (url.includes("/channels/") && method === "PATCH" && !url.includes("/messages")) return Response.json({ id: channelId, name: "Hyjal" });

    if (method === "GET" && url.includes("/messages")) return Response.json([]);

    if (method === "POST" || method === "PATCH") {
      if (method === "PATCH" && patches !== undefined) {
        const text = input instanceof Request ? await input.clone().text() : String(init?.body ?? "");
        patches.push(text);
      }

      seq += 1n;

      return Response.json({ id: String(seq), channel_id: channelId });
    }

    return Response.json({});
  };
}

function makeEnv(d1: D1Database, sent: string[], extra: Partial<Env> = {}): Env {
  return {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_PUBLIC_KEY: "00".repeat(32),
    DISCORD_CLIENT_SECRET: "synthetic-client",
    DISCORD_APPLICATION_ID: APP_ID,
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: REVIEW_CHANNEL,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: SIGNUPS_CHANNEL,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_PREP_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_BOT_LOG_CHANNEL_ID: OFFICERS_CHANNEL,
    FORM_SECRET,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { async fetch() { return Response.json([]); } },
    FILES: { async get() { return null; } },
    JOBS: { async send(job) { sent.push(job.id); } },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI_PREP_MODEL: PRIMARY_TEXT_MODEL,
    AI: { async run() { return { response: { draft: "D", public_summary: "P" } }; } },
    ...extra,
  };
}

function seedBase(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, signup_reminders) VALUES (?, 'Lead', 'officer', '[\"raid_lead\"]', '2099-01-01T00:00:00.000Z', 1)").run(LEAD_ID);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at, signup_reminders) VALUES (?, 'Raider', 'raider', '2099-01-01T00:00:00.000Z', 1)").run(RAIDER_ID);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'One', 'Warrior', 'Protection', 'tank', 1)").run(LEAD_ID);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, ?, 'Beta', 'Two', 'Mage', 'Frost', 'ranged', 1)").run(RAIDER_ID);
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('tank', 2, 2)").run();
  database.prepare("INSERT OR REPLACE INTO seat_targets (role, raid_seats, reserve_seats) VALUES ('ranged', 3, 2)").run();
}

function componentInput(customId: string, actorId: string, type: 3 | 5 = 3): CommandComponentInput {
  return {
    id: "comp-1",
    type,
    actorId,
    token: "tok",
    channelId: RAID_CHANNEL,
    guildId: GUILD_ID,
    customId,
    values: new Map(),
    selectedValues: [],
    messageId: "m-1",
  };
}

test("rejected and invalid Batch R inputs open zero store runtimes", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedBase(database);

  const sent: string[] = [];
  const transport = makeTransport();
  const env = makeEnv(d1, sent);
  const ctx: CommandContext = { env, context: { waitUntil() {} }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW };
  const tracker = trackAllStores(t);

  await run(d1, createRaid({ member_id: LEAD_ID }, { title: "", startsAt: "bad", endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
  assert.deepEqual(await run(d1, resolveCommandRaids("next", NOW, "Not/A_Zone")), []);
  await assert.rejects(() => run(d1, setSignupGroups(1, [{ memberId: LEAD_ID, group: 9 }])), RangeError);
  await run(d1, handleStrategiesRequest(new Request("https://example.test/api/addon/strategies"), NOW));
  const emptyReceipt = recordCalendarReceipt(LEAD_ID, [], NOW);
  assert.equal(Exit.isExit(emptyReceipt), true);
  const receiptCounted = countD1(d1);
  assert.deepEqual((await receiptCounted.measure(() => run(receiptCounted, emptyReceipt))).counts, { statements: 0, batches: 0 });
  await runTestEffect(d1, rosterReminderCurrent(`roster-reminder:1:${Date.parse(START)}:${Date.parse(NOW)}`, NOW));
  const badRaidCounted = countD1(d1);
  assert.deepEqual((await badRaidCounted.measure(() => runPrepared(badRaidCounted, prepareRaidCommandComponent(componentInput("tiger-team:command:raid:confirm:p1:bad", LEAD_ID), ctx)))).counts, { statements: 0, batches: 0 });
  assert.deepEqual((await badRaidCounted.measure(() => runPrepared(badRaidCounted, prepareNudgeComponent(componentInput("tiger-team:command:nudge:in:1:bad", RAIDER_ID), ctx)))).counts, { statements: 0, batches: 0 });
  const badStrat = await prepareBossStrategyComponent(componentInput("tiger-team:command:strat:confirm:1:bad", LEAD_ID), { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW });
  assert.equal(Exit.isExit(badStrat) && Exit.isSuccess(badStrat) && badStrat.value === null, true);

  const created = await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: LEAD_ID }, { id: "j-1", job_key: "j-1", kind: "raid_reminder", payload: JSON.stringify({ raid_id: 1 }), now: NOW })));
  tracker.reset();

  const unknownJob = processRaidJob({ ...created.job, kind: "unknown" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(unknownJob) && Exit.isSuccess(unknownJob) && unknownJob.value === false, true);
  const doneJob = processRaidJob({ ...created.job, state: "done" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(doneJob) && Exit.isSuccess(doneJob) && doneJob.value === true, true);
  const unknownRaidJob = processRaidCommandJob({ ...created.job, kind: "unknown" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(unknownRaidJob) && Exit.isSuccess(unknownRaidJob) && unknownRaidJob.value === false, true);
  const doneRaidJob = processRaidCommandJob({ ...created.job, kind: "raid_command_post", state: "done" }, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));
  assert.equal(Exit.isExit(doneRaidJob) && Exit.isSuccess(doneRaidJob) && doneRaidJob.value === true, true);
  const badMaint = runRaidMaintenance(env, "not-iso", noopTelemetry);

  assert.equal(Exit.isExit(badMaint) && Exit.isFailure(badMaint), true);

  if (Exit.isExit(badMaint) && Exit.isFailure(badMaint)) {
    const error = Cause.findErrorOption(badMaint.cause);
    assert.equal(Option.isSome(error), true);

    if (Option.isSome(error)) {
      assert.ok(error.value instanceof D1Failed);
      assert.equal(error.value.operation, "raid-jobs.runRaidMaintenance");
      assert.ok(error.value.cause instanceof RangeError);
      assert.equal(error.value.cause.message, "Raid maintenance time must be ISO 8601");
    }
  }

  const badRecovery = recoverPrepDraftApprovals(env, "not-iso", () => Effect.succeed(null), withDiscordGlobalLimit(transport, createDiscordGlobalLimit()));

  assert.equal(Exit.isExit(badRecovery) && Exit.isFailure(badRecovery), true);

  if (Exit.isExit(badRecovery) && Exit.isFailure(badRecovery)) {
    const error = Cause.findErrorOption(badRecovery.cause);
    assert.equal(Option.isSome(error), true);

    if (Option.isSome(error)) {
      assert.ok(error.value instanceof D1Failed);
      assert.equal(error.value.operation, "prep-draft-approval.recover");
      assert.ok(error.value.cause instanceof RangeError);
      assert.equal(error.value.cause.message, "Prep approval timestamp must be a valid ISO string");
    }
  }

  const closed = approvePrepDraft(env, {
    draft: {
      id: "d-closed",
      raidId: 1,
      actorId: LEAD_ID,
      status: "approved",
      body: "Body",
      bossPlans: "{}",
      assignedMemberIds: "[]",
      messageId: null,
      revision: 1,
      approvedBy: LEAD_ID,
      approvalRevision: 1,
      approvalAttempt: 1,
      approvalRetries: 0,
      approvalClaimedAt: null,
      updatedAt: NOW,
    },
    actorId: LEAD_ID,
    now: NOW,
    transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  }, () => Effect.succeed(null));

  assert.equal(Exit.isExit(closed) && Exit.isSuccess(closed) && Predicate.hasProperty(closed.value, "kind") && closed.value.kind === "closed", true);
  tracker.assertAllReleased();
  await assert.rejects(() => run(env, badRecovery), RangeError);
});

test("Batch R role denials and valid single or multi-item operations each open one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  const realFetch = globalThis.fetch;
  const transport = makeTransport();
  globalThis.fetch = transport;

  t.after(() => {
    globalThis.fetch = realFetch;
    database.close();
  });

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  seedBase(database);

  const sent: string[] = [];
  const env = makeEnv(d1, sent);
  const pending: Promise<void>[] = [];
  const ctx: CommandContext = { env, context: { waitUntil(p) { pending.push(p); } }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW };

  const r1 = await run(d1, createRaid({ member_id: LEAD_ID }, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
  const r2 = await run(d1, createRaid({ member_id: LEAD_ID }, { title: "Sunday Karazhan", startsAt: START_TWO, endsAt: END_TWO, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
  assert.equal(r1.kind, "created");
  assert.equal(r2.kind, "created");

  await run(d1, signup({ member_id: RAIDER_ID }, { raidId: r1.raid.id, characterId: 2, role: "ranged", state: "in", now: "2099-12-10T00:00:00.000Z", cutoffAt: CUTOFF }));
  await run(d1, buildRosterProposal({ member_id: LEAD_ID }, { proposalId: "p1", raidId: r1.raid.id, localDate: "2099-12-14", now: NOW, expiresAt: EXPIRES }));
  await run(d1, createProposalAction({ member_id: LEAD_ID }, { id: "ac1", proposalId: "p1", actorId: LEAD_ID, action: "confirm", payload: "", now: NOW, expiresAt: EXPIRES }));
  await run(d1, confirmRosterProposal({ member_id: LEAD_ID }, { proposalId: "p1", actionId: "ac1", now: "2099-12-14T01:05:00.000Z" }));
  await run(d1, Effect.flatMap(StrategyStore, store => store.saveSetup({ forum_id: "300000000000000099" }, LEAD_ID, NOW)));
  const stratDraft = await run(d1, Effect.flatMap(StrategyStore, store => store.saveDraft({ strategy: STRATEGY, threadId: THREAD_ID, draftedBy: LEAD_ID, now: NOW })));

  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', ?, 'hash1', 'main', ?)").run(LEAD_ID, NOW);
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'strategy_edit', 1000, ?, 1, ?)").run(JSON.stringify({ kind: "strategy_edit", night: "wednesday", boss_key: "attumen", strategy_id: stratDraft.id, text: "## P1\n- Move" }), NOW);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, message_id, created_at, updated_at) VALUES ('dr1', ?, ?, 'ready', 'Body', '{}', '[]', 'm1', ?, ?)").run(r1.raid.id, LEAD_ID, NOW, NOW);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, message_id, created_at, updated_at) VALUES ('dr2', ?, ?, 'ready', 'Body', '{}', '[]', 'm2', ?, ?)").run(r1.raid.id, LEAD_ID, NOW, NOW);

  const tracker = trackAllStores(t);

  const expectOne = async (label: string, run: () => Promise<void>) => {
    tracker.reset();
    await run();
    tracker.assertAllReleased();
  };

  await expectOne("createRaid denied", async () => {
    await run(d1, createRaid({ member_id: RAIDER_ID }, { title: "X", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
  });
  await expectOne("raidCheckReport denied", async () => {
    await runTestEffect(d1, raidCheckReport(RAIDER_ID, String(r1.raid.id), NOW));
  });
  await expectOne("raidCheckReport ok", async () => {
    await runTestEffect(d1, raidCheckReport(LEAD_ID, String(r1.raid.id), NOW));
  });
  await expectOne("canDecidePrepDraft", async () => {
    assert.equal(await runTestEffect(d1, canDecidePrepDraft(LEAD_ID)), true);
  });

  const stratConfirmId = await signCommandId("strat", "confirm", String(stratDraft.id), FORM_SECRET);
  await expectOne("handleBossStrategyComponent denied", async () => {
    await runPrepared(env, prepareBossStrategyComponent(componentInput(stratConfirmId, RAIDER_ID), { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW }));
  });
  await expectOne("handleBossStrategyComponent confirm", async () => {
    await runPrepared(env, prepareBossStrategyComponent(componentInput(stratConfirmId, LEAD_ID), { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now: NOW }));
  });
  await expectOne("buildStrategyReply", async () => {
    await run(d1, buildStrategyReply());
  });
  await expectOne("processStrategyEdits", async () => {
    await runTestEffect(env, processStrategyEdits(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { id: "dev1", memberId: LEAD_ID }, NOW));
  });

  const dr1 = await runTestEffect(d1, readPrepDraft("dr1"));
  const dr2 = await runTestEffect(d1, readPrepDraft("dr2"));
  assert.ok(dr1 !== null && dr2 !== null);

  await expectOne("savePrepDraftEdit", async () => {
    await runTestEffect(env, savePrepDraftEdit(env, { draft: dr1, actorId: LEAD_ID, plan: { bosses: [{ boss: "Boss One", assignments: [], notes: "Updated", sources: [] }], removed: [] }, now: NOW, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()) }));
  });
  const dr1Edited = await runTestEffect(d1, readPrepDraft("dr1"));
  assert.ok(dr1Edited !== null);
  await expectOne("approvePrepDraft", async () => {
    await runTestEffect(env, approvePrepDraft(env, { draft: dr1Edited, actorId: LEAD_ID, now: NOW, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()) }, () => Effect.succeed("https://example.test/brief")));
  });
  await expectOne("discardPrepDraft", async () => {
    await runTestEffect(env, discardPrepDraft(env, { draft: dr2, actorId: LEAD_ID, now: NOW, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()) }));
  });

  const rosterBoth: CommandInput = {
    id: "cmd-both",
    actorId: LEAD_ID,
    token: "tok",
    channelId: RAID_CHANNEL,
    guildId: GUILD_ID,
    name: "roster",
    path: ["roster", "show"],
    values: new Map([["raid", "both"]]),
    users: {},
  };

  await expectOne("handleRaidCommand roster show both", async () => {
    await runTestEffect(env, handleRaidCommand(rosterBoth, ctx));
  });

  await expectOne("runRaidMaintenance", async () => {
    await runTestEffect(env, runRaidMaintenance(env, NOW, noopTelemetry));
  });
  await expectOne("runRaidCommandMaintenance", async () => {
    await runTestEffect(env, runRaidCommandMaintenance(env, NOW));
  });
  await expectOne("runSignupReminders", async () => {
    await runTestEffect(env, runSignupReminders(env, NOW, withDiscordGlobalLimit(transport, createDiscordGlobalLimit())));
  });

  tracker.reset();
  const { DISCORD_OFFICERS_CHANNEL_ID: _ignored, ...noOfficersEnv } = env;
  const zeroRemindersDb = countD1(noOfficersEnv.DB);
  const skippedReminders = runRosterReminders(noOfficersEnv, NOW, queueChannelMessageEffect);
  assert.ok(Exit.isExit(skippedReminders));
  assert.deepEqual((await zeroRemindersDb.measure(() => runTestEffect(zeroRemindersDb, skippedReminders))).counts, { statements: 0, batches: 0 });
  tracker.assertAllReleased();

  await expectOne("runRosterReminders", async () => {
    await runTestEffect(env, runRosterReminders(env, NOW, queueChannelMessageEffect));
  });
});

test("consumeJobs and worker.scheduled share one disposed runtime across due Batch R raid work", async t => {
  const { database, d1 } = openMigratedDatabase();
  const fixture = patchbotFixture();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    database.close();
    fixture.close();
  });

  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  seedBase(database);

  const created = await run(d1, createRaid({ member_id: LEAD_ID }, { title: "Wednesday Karazhan", startsAt: START, endsAt: END, instance: "Karazhan", size: 10, isOptional: false, now: NOW }));
  assert.equal(created.kind, "created");

  const sent: string[] = [];
  const transport = makeTransport();
  const env = makeEnv(d1, sent);
  await run(d1, Effect.flatMap(JobsStore, store => store.create({ member_id: "raid-automation" }, { id: "raid_reminder:1", job_key: "raid_reminder:1", kind: "raid_reminder", payload: JSON.stringify({ raid_id: created.raid.id }), now: NOW })));
  await runTestEffect(env, queueChannelMessage(env, { jobId: "raid-msg:1", channelId: RAID_CHANNEL }, { content: "hi" }, NOW));
  const tracker = trackAllStores(t);
  const acked: string[] = [];

  await consumeJobs({
    messages: [
      { body: { id: "raid_reminder:1" }, ack() { acked.push("raid_reminder:1"); }, retry() {} },
      { body: { id: "raid-msg:1" }, ack() { acked.push("raid-msg:1"); }, retry() {} },
    ],
  }, env, transport);

  assert.deepEqual(acked, ["raid_reminder:1", "raid-msg:1"]);
  tracker.assertAllReleased();

  const tickNow = "2026-12-14T01:30:00.000Z";
  seedBase(fixture.database);
  fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title) VALUES (1, '2026-12-14T02:00:00.000Z', '2026-12-14T04:00:00.000Z', 'Hyjal Summit', 20, 0, 'planned', 'Hyjal')").run();
  fixture.database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, body, boss_plans, assigned_member_ids, revision, approved_by, approval_revision, approval_attempt, approval_claimed_at, created_at, updated_at) VALUES ('dr-stale', 1, ?, 'publishing', NULL, '{}', '[]', 1, NULL, NULL, 1, '2026-12-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z', '2026-12-14T01:00:00.000Z')").run(LEAD_ID);

  const tickSent: string[] = [];
  const tickEnv = makeEnv(fixture.env.DB, tickSent, { DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL, DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: "" });
  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: tickEnv.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: fixture.transport } });

  tracker.reset();
  await worker.scheduled({ scheduledTime: Date.parse(tickNow) }, tickEnv);

  assert.equal(tickSent.includes("raid_reminder:1"), true);
  assert.equal(tickSent.some(id => id.startsWith(`roster-launcher:${OFFICERS_CHANNEL}:`)), true);
  assert.equal(fixture.database.prepare("SELECT status FROM prep_ai_drafts WHERE id = 'dr-stale'").get()?.["status"], "failed");
  tracker.assertAllReleased();
});

test("handleRequest raid-card withdraw and agent tool calls each open one disposed runtime", async t => {
  const { database, d1 } = openMigratedDatabase();
  const realFetch = globalThis.fetch;
  const patches: string[] = [];
  const transport = makeTransport(patches);
  globalThis.fetch = transport;

  t.after(() => {
    globalThis.fetch = realFetch;
    database.close();
  });

  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  seedBase(database);

  const eventId = "0123456789abcdef";

  const event: GuildEvent = {
    ...decodeEventInput({
      kind: "raid",
      title: "Wednesday Karazhan",
      description: "Synthetic",
      startsAt: START,
      endsAt: END,
      timeZone: "America/Chicago",
      channelId: RAID_CHANNEL,
      status: "published",
      capacity: 10,
      reminderMinutes: [],
      options: [
        { id: "tank", label: "Tank", capacity: 2 },
        { id: "healer", label: "Healer", capacity: 2 },
        { id: "dps", label: "DPS", capacity: 6 },
      ],
    }),
    id: eventId,
    status: "published",
    creatorId: LEAD_ID,
    createdAt: "2099-12-01T00:00:00.000Z",
    updatedAt: "2099-12-01T00:00:00.000Z",
    version: 1,
    attendees: [],
  };

  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title, event_id) VALUES (1, ?, ?, 'Karazhan', 10, 0, 'cancelled', 'Wednesday Karazhan', ?)").run(START, END, eventId);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title) VALUES (2, ?, ?, 'Karazhan', 10, 0, 'planned', 'Sunday Karazhan')").run(START_TWO, END_TWO);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, is_optional, status, title) VALUES (3, '2099-12-10T02:00:00.000Z', '2099-12-10T04:00:00.000Z', 'Karazhan', 10, 0, 'done', 'Past Karazhan')").run();
  database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (3, ?, 2, 'present', 120, ?, '2099-12-10T04:00:00.000Z')").run(RAIDER_ID, LEAD_ID);

  const { publicKey, sign } = await createInteractionSigner("https://example.test");
  const sent: string[] = [];

  const env = makeEnv(d1, sent, {
    DISCORD_PUBLIC_KEY: publicKey,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE_ID }),
    AGENT_RUN_TOKEN_SECRET: FORM_SECRET,
    EVENT_OBJECT: {
      getByName: () => ({
        read: async () => event,
        create: async () => ({ event }),
        signup: async () => ({ event }),
        edit: async () => ({ event }),
        transition: async () => ({ event }),
        wake: async () => undefined,
      }),
    },
  });

  const tracker = trackAllStores(t);
  const clock = () => new Date(NOW);

  await t.test("raid-card withdraw button", async () => {
    const customId = await signCommandId("event", "w", eventId, FORM_SECRET);

    const request = await sign({
      id: "600000000000000001",
      application_id: APP_ID,
      guild_id: GUILD_ID,
      channel_id: RAID_CHANNEL,
      type: 3,
      token: "tok-withdraw",
      member: { user: { id: LEAD_ID } },
      data: { custom_id: customId },
      message: { id: "700000000000000001" },
    });

    const pending: Promise<unknown>[] = [];
    patches.length = 0;
    tracker.reset();
    const response = await handleRequest(request, env, { waitUntil(promise) { pending.push(promise); } }, undefined, transport, clock);
    await Promise.all(pending);
    const replyText = `${await response.text()}\n${patches.join("\n")}`;
    assert.equal(response.status, 200);
    assert.equal(replyText.includes("I couldn't change your signup."), true, `unexpected withdraw reply: ${replyText}`);
    tracker.assertAllReleased();
  });

  const runId = "710000000000000001";
  const leaseUntil = new Date(Date.parse(NOW) + 3_600_000).toISOString();
  database.prepare("INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day) VALUES (?, ?, 'Lead', ?, 'check', ?, '2099-12-13')").run(runId, LEAD_ID, OFFICERS_CHANNEL, NOW);
  database.prepare("INSERT INTO bot_runs (run_id, owner, conversation_key, state, lease_owner, lease_until, created_at) VALUES (?, 'runner', 'k-raid', 'running', 'w1', ?, ?)").run(runId, leaseUntil, NOW);
  const token = await signRunToken(FORM_SECRET, { v: 1, run: runId, requester: LEAD_ID, channel: OFFICERS_CHANNEL, guild: GUILD_ID, dm: false, exp: Date.parse(NOW) + 3_600_000 });

  const decodeToolReply = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String, isError: Schema.Boolean }));

  for (const [label, tool, args] of [
    ["raid_check", "raid_check", { raid: 2 }],
    ["raid_attendance", "raid_attendance", { raid: 3 }],
    ["my_attendance reuses the request runtime for RaidStore", "my_attendance", {}],
  ] as const) {
    await t.test(`agent tool ${label}`, async () => {
      const request = new Request(`https://example.test/agent-tools/read/${tool}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ callId: `call-${tool}`, arguments: JSON.stringify(args) }),
      });

      tracker.reset();
      const response = await handleRequest(request, env, { waitUntil() {} }, undefined, transport, clock);
      assert.equal(response.status, 200);
      const reply = decodeToolReply(await response.json());
      assert.equal(reply.isError, false, `unexpected tool error for ${label}: ${reply.text}`);
      tracker.assertAllReleased();
    });
  }
});
