import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { looseStruct } from "@tiger/core/schema";
import { evaluateStackOffline, extractWorkerSnapshot } from "../../../tools/infra-contract/alchemy-extract.ts";
import { BOT_RETAINED_MIGRATION_STUBS, botContractRootFiles } from "../../../tools/infra-contract/check.ts";
import { formatFindings, verifyWorkerBindings } from "../../../tools/infra-contract/model.ts";
import { createProgramForConfig, extractConsumerContract } from "../../../tools/infra-contract/ts-extract.ts";
import BotStack from "../alchemy.run.ts";
import {
  WARCRAFT_LOGS_BINDING_NAMES,
  warcraftLogsInheritedBindings,
  warcraftLogsSecretNames,
} from "../cartridges/warcraftlogs.infra.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { PRODUCTION_SECRET_NAMES } from "../production-secrets.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";
import { toolbox } from "../src/agent-tools.ts";
import { WARCRAFT_LOGS_OFF_STATUS, WarcraftLogsOff } from "../src/cartridges/warcraftlogs/off.ts";
import { WarcraftLogs } from "../src/cartridges/warcraftlogs/service.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { consumeJobs, type Env } from "../src/index.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { botOperationLayer, type BotOperation } from "../src/operation-layer.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { processRaidJob, type RaidJobEnv } from "../src/raid-jobs.ts";
import { JobsStore, type JobRecord } from "../src/stores/jobs-store.ts";
import { PullStore } from "../src/stores/pull-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { runLayer } from "./run-effect.ts";
import { CODE, ENV_SECRETS, FakeWcl, MEMBER_ID, NOW, OFFICER_ID, QUOTA, RAID, REPORT_END, REPORT_START, fixture, reportBody } from "./warcraftlogs-fixture.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const FORM_SECRET = "synthetic-wcl-form-secret-over-32-characters";

const decodeReply = Schema.decodeUnknownSync(looseStruct({
  status: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
}));

const decodeDiscordReply = Schema.decodeUnknownSync(Schema.Struct({
  data: Schema.Struct({ content: Schema.String }),
}));

function wclCommand(pathParts: readonly string[], values: readonly (readonly [string, string | number | boolean])[], actorId = MEMBER_ID): CommandInput {
  return {
    id: "interaction-1",
    name: "wcl",
    path: pathParts,
    actorId,
    channelId: "300000000000000001",
    guildId: "200000000000000001",
    token: "synthetic-token",
    values: new Map(values),
    users: {},
  };
}

function createNoWclTransport() {
  let calls = 0;
  let wclCalls = 0;

  const transport: typeof fetch = async (input, init) => {
    calls += 1;
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname.endsWith("warcraftlogs.com")) {
      wclCalls += 1;
      throw new Error(`Unexpected Warcraft Logs API request: ${init?.method ?? "GET"} ${url.href}`);
    }

    throw new Error(`Unexpected outbound request: ${init?.method ?? "GET"} ${url.href}`);
  };

  return {
    transport,
    discord: () => withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    calls: () => calls,
    wclCalls: () => wclCalls,
  };
}

function syntheticBotEnv(db: ReturnType<typeof fixture>["db"], includeWclSecrets: boolean) {
  return {
    DB: db,
    ...(includeWclSecrets ? ENV_SECRETS : { WCL_GUILD_ID: ENV_SECRETS.WCL_GUILD_ID }),
    FORM_SECRET,
    DISCORD_BOT_TOKEN: "synthetic-discord-token",
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_APPLICATION_ID: "100000000000000001",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000003",
    DISCORD_CHIEF_OF_STAFF_CHANNEL_ID: "300000000000000004",
    DISCORD_RANK_ROLE_IDS: "{}",
    DISCORD_CREW_ROLE_IDS: "{}",
    DISCORD_GM_ROLE_ID: "400000000000000005",
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    AI_GATEWAY_NAME: "synthetic-gateway",
    AI_REVIEW_MODEL: "synthetic-review-model",
    DISCORD_RAID_CHANNEL_ID: "300000000000000010",
    AH_FILES: new MemoryAuctionBucket(),
    AI: { run: async () => ({ response: "ok" }) },
  };
}

test("WarcraftLogsOff keeps core bot tools working while returning clean unconfigured responses with zero Warcraft Logs API calls", async t => {
  const f = fixture();
  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO raid_wcl_reports (raid_id, report_code, link_method, linked_by, linked_at) VALUES (1, ?, 'manual', ?, ?)").run(CODE, OFFICER_ID, NOW);

  const env = syntheticBotEnv(f.db, true);
  const net = createNoWclTransport();
  const offLayer: Layer.Layer<BotOperation> = Layer.merge(botOperationLayer(env), WarcraftLogsOff);

  const status = await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.status(env)));
  assert.deepEqual(status, WARCRAFT_LOGS_OFF_STATUS);

  const row = {
    message_id: "700000000000000100",
    channel_id: "700000000000000101",
    requester_id: MEMBER_ID,
    request_text: `how did raid go? compare https://forever.warcraftlogs.com/reports/${CODE}`,
    created_at: NOW,
    reference_id: null,
  };

  const memberTools = await runLayer(
    offLayer,
    toolbox(env, net.discord(), row, {
      holds: rolesOf("raider"),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: row.request_text,
    }),
  );

  const runTool = async (tools: typeof memberTools, name: string, args: Schema.JsonObject) => {
    const found = tools.find(tool => tool.definition.function.name === name);
    assert.ok(found !== undefined, `tool ${name} must exist`);
    const raw = await runLayer(offLayer, found.run(JSON.stringify(args), { id: `call-${name}` }).pipe(Effect.orDie));

    return decodeReply(JSON.parse(raw));
  };

  const scheduleTool = memberTools.find(tool => tool.definition.function.name === "raid_schedule");
  assert.ok(scheduleTool !== undefined);
  const scheduleRaw = await runLayer(offLayer, scheduleTool.run("{}", { id: "call-raid_schedule" }).pipe(Effect.orDie));
  assert.equal(Array.isArray(JSON.parse(scheduleRaw)), true);

  const facts = await runTool(memberTools, "guild_facts", { topic: "raids" });
  assert.equal(facts.error, undefined);

  for (const [name, args] of [
    ["raid_log_summary", {}],
    ["raid_log_fight", { fight: 2, section: "deaths" }],
    ["raid_log_pull", { fight: 2 }],
    ["raid_log_player", { player: "Nix" }],
    ["raid_log_compare", { baseline: "last_week" }],
    ["wcl_search", { action: "guild", boss: "Rage Winterchill" }],
    ["compare_report", { theirs: `https://forever.warcraftlogs.com/reports/${CODE}` }],
    ["review_player", { boss: "Rage Winterchill" }],
    ["raid_night_review", {}],
  ] as const) {
    const reply = await runTool(memberTools, name, args);
    assert.equal(reply.status, "disabled", name);
    assert.match(reply.message ?? "", /not set up/u, name);
  }

  const queryReply = await runTool(memberTools, "wcl_query", { query: `query { reportData { report(code: "${CODE}") { title } } }` });
  assert.equal(queryReply.error, "Warcraft Logs is not set up on this bot.");

  const goalReply = await runTool(memberTools, "save_goal", { boss: "Rage Winterchill", metric: "active_percent", target: 90 });
  assert.match(goalReply.error ?? "", /not set up.*Nothing was saved/u);

  const officerTools = await runLayer(
    offLayer,
    toolbox(env, net.discord(), { ...row, requester_id: OFFICER_ID }, {
      holds: rolesOf("gm"),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: "link raid log",
    }),
  );

  const linkReply = await runTool(officerTools, "link_raid_log", { raid: 1, report: CODE, confirm: true });
  assert.match(linkReply.error ?? "", /not set up.*Nothing was changed/u);

  const officerSummary = await runTool(officerTools, "raid_log_summary", {});
  assert.equal(officerSummary.status, "disabled");
  assert.match(officerSummary.message ?? "", /not set up/u);

  const officerCompare = await runTool(officerTools, "raid_log_compare", { baseline: "last_week" });
  assert.equal(officerCompare.status, "disabled");
  assert.match(officerCompare.message ?? "", /not set up/u);

  const liveReadReply = await runTool(officerTools, "live_pull_analysis", {});
  assert.match(liveReadReply.error ?? "", /not set up/u);

  const liveToggleReply = await runTool(officerTools, "live_pull_analysis", { enabled: false });
  assert.match(liveToggleReply.error ?? "", /not set up.*Nothing was changed/u);
  assert.equal(
    f.database.prepare("SELECT value FROM settings WHERE key = 'live_pull_analysis'").get(),
    undefined,
    "WarcraftLogsOff must not mutate settings on live_pull_analysis",
  );

  const showResponse = await runLayer(
    offLayer,
    Effect.flatMap(WarcraftLogs, service => service.handleCommand(wclCommand(["wcl", "show"], [["raid", "1"]]), { env, transport: net.transport, now: NOW })),
  );

  assert.ok(showResponse !== null);
  assert.match(decodeDiscordReply(await showResponse.json()).data.content, /not set up/u);

  const linkCmdResponse = await runLayer(
    offLayer,
    Effect.flatMap(WarcraftLogs, service => service.handleCommand(wclCommand(["wcl", "link"], [["raid", "1"], ["report", CODE]], OFFICER_ID), { env, transport: net.transport, now: NOW })),
  );

  assert.ok(linkCmdResponse !== null);
  assert.match(decodeDiscordReply(await linkCmdResponse.json()).data.content, /not set up.*Nothing was changed/u);

  const signedControl = await signCommandId("wcl", "fight", "1_01234567", FORM_SECRET);

  const componentInput: CommandComponentInput = {
    id: "component-1",
    type: 3,
    customId: signedControl,
    actorId: MEMBER_ID,
    channelId: "300000000000000001",
    guildId: "200000000000000001",
    token: "synthetic-token",
    values: new Map(),
    selectedValues: ["2"],
    messageId: "500000000000000001",
  };

  const componentResponse = await runLayer(
    offLayer,
    Effect.flatMap(WarcraftLogs, service => service.handleComponent(componentInput, { env, transport: net.transport, now: NOW })),
  );

  assert.ok(componentResponse !== null);
  assert.match(decodeDiscordReply(await componentResponse.json()).data.content, /not set up/u);

  const foreignComponent = await runLayer(
    offLayer,
    Effect.flatMap(WarcraftLogs, service => service.handleComponent({ ...componentInput, customId: "tiger-team:command:other:action:1" }, { env, transport: net.transport, now: NOW })),
  );

  assert.equal(foreignComponent, null);

  await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.runGoalChecks(env, NOW, net.discord())));
  await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.runLivePullWatcher(env, NOW, net.discord())));
  await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.runLivePullMinute(env, NOW, net.transport)));

  const liveJob: JobRecord = {
    id: `live-pull:${CODE}:2`,
    job_key: `live-pull:${CODE}:2`,
    kind: "live_pull_analysis",
    payload: JSON.stringify({ report: CODE, fight: 2, scope: "raid" }),
    state: "enqueued",
    lease: 0,
    attempts: 0,
    error: null,
    result_ref: null,
    created_at: NOW,
    updated_at: NOW,
    finished_at: null,
  };

  assert.equal(await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.processLivePullJob(liveJob, env, net.discord(), NOW))), true);
  assert.equal(await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.processLivePullJob({ ...liveJob, kind: "raid_reminder" }, env, net.discord(), NOW))), false);

  const recentStart = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const recentEnd = new Date(Date.now() - 30 * 60_000).toISOString();
  f.database.prepare("DELETE FROM raid_wcl_reports").run();
  f.database.prepare("UPDATE raids SET status = 'done', starts_at = ?, ends_at = ? WHERE id = 1").run(recentStart, recentEnd);

  const createdRaidJob = await runLayer(
    offLayer,
    Effect.flatMap(JobsStore, store => store.create({ member_id: "test" }, {
      id: "raid_log_link:1",
      job_key: "raid_log_link:1",
      kind: "raid_log_link",
      payload: JSON.stringify({ raid_id: 1 }),
      now: NOW,
    })),
  );

  const raidJobEnv: RaidJobEnv = {
    ...env,
    JOBS: { send: async () => undefined },
  };

  assert.equal(await runLayer(offLayer, processRaidJob(createdRaidJob.job, raidJobEnv, net.discord())), true);
  assert.equal(f.database.prepare("SELECT result_ref FROM jobs WHERE id = 'raid_log_link:1'").get()?.["result_ref"], "wcl:disabled");
  assert.equal(net.wclCalls(), 0);
  assert.equal(net.calls(), 0, "WarcraftLogsOff must make zero total outbound HTTP/Discord calls");
});

test("botOperationLayer wires WarcraftLogsOff automatically when WCL credentials are omitted", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const unconfiguredEnv = syntheticBotEnv(f.db, false);
  const configuredEnv = syntheticBotEnv(f.db, true);
  const net = createNoWclTransport();
  const offLayer = botOperationLayer(unconfiguredEnv);

  const status = await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.status(configuredEnv)));
  assert.deepEqual(status, WARCRAFT_LOGS_OFF_STATUS);

  const runtime = await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.runtime(configuredEnv, net.transport, NOW)));
  assert.equal(runtime.client, null);

  const discovery = await runLayer(offLayer, Effect.flatMap(WarcraftLogs, service => service.discoverRaidReport(configuredEnv, net.transport, RAID, NOW)).pipe(Effect.orDie));
  assert.deepEqual(discovery, { status: "disabled" });
  assert.equal(net.wclCalls(), 0);
  assert.equal(net.calls(), 0);
});

test("WarcraftLogsLive preserves summary reads, report linking, and discovery when credentials are present", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const fake = new FakeWcl().standard().on("GuildReports", () => ({
    reportData: { reports: { has_more_pages: false, data: [{ code: CODE, title: "Hyjal", startTime: REPORT_START, endTime: REPORT_END, guild: { id: Number(ENV_SECRETS.WCL_GUILD_ID) }, guildTag: null, zone: { name: "Hyjal Summit" } }] } },
    rateLimitData: QUOTA,
  })).on("ReportFights", () => ({
    reportData: { report: reportBody(CODE) },
    rateLimitData: QUOTA,
  }));

  const env = syntheticBotEnv(f.db, true);
  const liveLayer = botOperationLayer(env);

  const status = await runLayer(liveLayer, Effect.flatMap(WarcraftLogs, service => service.status(env)));
  assert.deepEqual(status, { configured: true });

  const discovered = await runLayer(liveLayer, Effect.flatMap(WarcraftLogs, service => service.discoverRaidReport(env, fake.fetch, RAID, NOW)).pipe(Effect.orDie));
  assert.deepEqual(discovered, { status: "linked", code: CODE });

  const row = {
    message_id: "700000000000000101",
    channel_id: "700000000000000102",
    requester_id: MEMBER_ID,
    request_text: "how did raid go?",
    created_at: NOW,
    reference_id: null,
  };

  const tools = await runLayer(
    liveLayer,
    toolbox(env, withDiscordGlobalLimit(fake.fetch, createDiscordGlobalLimit()), row, {
      holds: rolesOf("raider"),
      dm: true,
      intake: NO_INTAKE,
      ledger: new PrivacyLedger(),
      question: row.request_text,
    }),
  );

  const summary = tools.find(tool => tool.definition.function.name === "raid_log_summary");
  assert.ok(summary !== undefined);
  const summaryReply = decodeReply(JSON.parse(await runLayer(liveLayer, summary.run("{}", { id: "call-live-summary" }).pipe(Effect.orDie))));
  assert.equal(summaryReply.status, "ok");
  assert.ok(fake.calls.length > 0);
});

test("removing Warcraft Logs infrastructure bindings drops only its optional credentials and leaves core bindings intact", async () => {
  assert.deepEqual(WARCRAFT_LOGS_BINDING_NAMES, ["WCL_CLIENT_ID", "WCL_CLIENT_SECRET"]);
  assert.deepEqual(warcraftLogsSecretNames({}), []);
  assert.deepEqual(warcraftLogsSecretNames({ TIGER_TEAM_WARCRAFT_LOGS: "1" }), WARCRAFT_LOGS_BINDING_NAMES);
  assert.deepEqual(warcraftLogsInheritedBindings({}), []);
  assert.deepEqual(warcraftLogsInheritedBindings({ TIGER_TEAM_WARCRAFT_LOGS: "1" }), [
    { type: "inherit", name: "WCL_CLIENT_ID" },
    { type: "inherit", name: "WCL_CLIENT_SECRET" },
  ]);

  const enabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: { TIGER_TEAM_WARCRAFT_LOGS: "1" },
  });

  const disabledStack = await evaluateStackOffline(BotStack, {
    stage: "prod",
    processEnv: {},
  });

  const enabledBot = extractWorkerSnapshot(enabledStack, "Bot", "bot");
  const disabledBot = extractWorkerSnapshot(disabledStack, "Bot", "bot");

  const removedNames = [...enabledBot.bindings.keys()].filter(name => !disabledBot.bindings.has(name)).toSorted();
  const addedNames = [...disabledBot.bindings.keys()].filter(name => !enabledBot.bindings.has(name)).toSorted();

  assert.deepEqual(removedNames, ["WCL_CLIENT_ID", "WCL_CLIENT_SECRET"]);
  assert.deepEqual(addedNames, []);

  assert.equal(disabledBot.bindings.get("DB")?.kind, "d1");
  assert.equal(disabledBot.bindings.get("FILES")?.kind, "r2_bucket");
  assert.equal(disabledBot.bindings.get("JOBS")?.kind, "queue");
  assert.equal(disabledBot.bindings.get("JOBS_DLQ_NAME")?.kind, "text");

  for (const secretName of PRODUCTION_SECRET_NAMES) {
    assert.equal(disabledBot.bindings.get(secretName)?.kind, "inherit", `core secret ${secretName} must remain inherited`);
  }

  const program = createProgramForConfig(
    path.join(REPO_ROOT, "tools/infra-contract/tsconfig.json"),
    botContractRootFiles(REPO_ROOT),
  );

  const botConsumer = extractConsumerContract(program, {
    envFilePath: path.join(REPO_ROOT, "apps/bot/src/index.ts"),
    envTypeName: "Env",
    entryFilePath: path.join(REPO_ROOT, "apps/bot/src/main.ts"),
  });

  const findings = verifyWorkerBindings({
    snapshot: disabledBot,
    consumer: botConsumer,
    allowedUndeclared: BOT_RETAINED_MIGRATION_STUBS,
    stageKindOverrides: new Map([["AI", ["ai"]]]),
  });

  assert.deepEqual(findings, [], formatFindings(findings));
});

test("WarcraftLogsOff queue consumer completes live_pull_analysis jobs and skips queued pulls and nights with zero Warcraft Logs API calls", async t => {
  const f = fixture();
  t.after(() => f.database.close());

  const net = createNoWclTransport();
  const baseEnv = syntheticBotEnv(f.db, false);

  const queueEnv: Env = {
    ...BOT_ENV_DEFAULTS,
    ...PROD_VARS,
    DB: f.db,
    AH_FILES: new MemoryAuctionBucket(),
    PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    ASSETS: { fetch: async () => new Response("ok") },
    DISCORD_PUBLIC_KEY: "0".repeat(64),
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_APPLICATION_ID: baseEnv.DISCORD_APPLICATION_ID,
    DISCORD_GUILD_ID: baseEnv.DISCORD_GUILD_ID,
    DISCORD_BOT_TOKEN: baseEnv.DISCORD_BOT_TOKEN,
    DISCORD_MENTION_HOOK_SECRET: FORM_SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: baseEnv.DISCORD_OFFICERS_CHANNEL_ID,
    DISCORD_RAID_CHANNEL_ID: baseEnv.DISCORD_RAID_CHANNEL_ID,
    DISCORD_REVIEW_CHANNEL_ID: baseEnv.DISCORD_OFFICERS_CHANNEL_ID,
    DISCORD_APPLICATIONS_CHANNEL_ID: baseEnv.DISCORD_OFFICERS_CHANNEL_ID,
    DISCORD_APPLY_CHANNEL_ID: baseEnv.DISCORD_OFFICERS_CHANNEL_ID,
    DISCORD_TRIAL_ROLE_ID: "400000000000000006",
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: baseEnv.DISCORD_OFFICERS_CHANNEL_ID,
    AGENT_RUN_TOKEN_SECRET: FORM_SECRET,
    FILES: { async get() { return null; } },
    FORM_SECRET,
    JOBS: { async send() {} },
    JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
    AI: { async run() { return { response: "ok" }; } },
    AI_GATEWAY_NAME: baseEnv.AI_GATEWAY_NAME,
    AI_REVIEW_MODEL: baseEnv.AI_REVIEW_MODEL,
  };

  const pullJobId = `live-pull:${CODE}:2`;
  const nightJobId = "live-night:raid:1";
  const seedLayer = botOperationLayer(queueEnv);

  await runLayer(
    seedLayer,
    Effect.gen(function* () {
      const pulls = yield* PullStore;
      const jobs = yield* JobsStore;
      const actor = { member_id: "live-pulls" };

      yield* pulls.insertPull({
        ref: { scope: "raid", id: 1 },
        reportCode: CODE,
        fight: 2,
        boss: "Rage Winterchill",
        pullNumber: 2,
        state: "queued",
        reason: null,
        now: NOW,
      });

      yield* pulls.saveFightState({
        ref: { scope: "raid", id: 1 },
        threadName: "Hyjal",
        now: NOW,
        fightsEndAt: NOW,
        fightLive: false,
      });

      yield* pulls.queueNightSummary({ scope: "raid", id: 1 }, NOW);

      yield* jobs.create(actor, {
        id: pullJobId,
        job_key: pullJobId,
        kind: "live_pull_analysis",
        payload: JSON.stringify({ report: CODE, fight: 2, scope: "raid" }),
        now: NOW,
      });

      yield* jobs.markEnqueued(actor, { id: pullJobId, now: NOW });

      yield* jobs.create(actor, {
        id: nightJobId,
        job_key: nightJobId,
        kind: "live_pull_analysis",
        payload: JSON.stringify({ night: 1, scope: "raid" }),
        now: NOW,
      });

      yield* jobs.markEnqueued(actor, { id: nightJobId, now: NOW });
    }),
  );

  const acked: string[] = [];
  const retried: string[] = [];

  await consumeJobs(
    {
      queue: "tiger-team-jobs",
      messages: [pullJobId, nightJobId].map(id => ({
        body: { id },
        ack() { acked.push(id); },
        retry() { retried.push(id); },
      })),
    },
    queueEnv,
    net.transport,
  );

  assert.deepEqual(acked, [pullJobId, nightJobId]);
  assert.deepEqual(retried, []);
  assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(pullJobId)?.["state"], "done");
  assert.equal(f.database.prepare("SELECT state FROM jobs WHERE id = ?").get(nightJobId)?.["state"], "done");
  const pullRow = f.database.prepare("SELECT state, reason FROM live_pulls WHERE report_code = ? AND fight = 2").get(CODE);
  assert.equal(pullRow?.["state"], "skipped");
  assert.equal(pullRow?.["reason"], "off");
  assert.equal(
    f.database.prepare("SELECT summary_state FROM live_pull_nights WHERE raid_id = 1").get()?.["summary_state"],
    "skipped",
  );
  assert.equal(net.wclCalls(), 0);
  assert.equal(net.calls(), 0);
});

test("deploy workflow keeps Warcraft Logs enabled in production unless TIGER_TEAM_WARCRAFT_LOGS is set to 0", () => {
  const workflow = readFileSync(path.join(REPO_ROOT, ".github/workflows/deploy.yml"), "utf8");
  const deployStep = workflow.split("- name: Deploy prod")[1]?.split("- name:")[0] ?? "";

  assert.match(deployStep, /^\s*TIGER_TEAM_WARCRAFT_LOGS:\s*\$\{\{\s*vars\.TIGER_TEAM_WARCRAFT_LOGS \|\| '1'\s*\}\}$/mu);
});
