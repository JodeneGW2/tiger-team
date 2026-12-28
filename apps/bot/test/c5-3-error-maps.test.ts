import { BOT_ENV_DEFAULTS } from "./bot-env-defaults.ts";
import { failingD1 } from "./d1-fault-fixture.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { modelUsagePort } from "../src/domain/ai-budget.ts";
import { syncAddonCrafts } from "../src/domain/addon-sync.ts";
import { setRank } from "../src/domain/members.ts";
import { handleRequest, settleExpiredJobs, type Env } from "../src/index.ts";
import { handlePreparationCommand } from "../src/preparation-commands.ts";
import { BountyStoreError, mapBountyError } from "../src/stores/bounty-store.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { GearStoreError, mapGearError } from "../src/stores/gear-store.ts";
import { LootRecordsStoreError, mapLootRecordsError } from "../src/stores/loot-records-store.ts";
import { MemberKeyStoreError } from "../src/stores/member-key-store.ts";
import { PreparationStoreError, withPrep } from "../src/stores/preparation-store.ts";
import { PublicStoreError } from "../src/stores/public-store.ts";
import { mapRoleError, RoleStoreError } from "../src/stores/role-store.ts";
import { runWelcomeBoard } from "../src/welcome-board.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { createInteractionSigner, run, withTestStores } from "./run-effect.ts";

const NOW = "2026-12-18T19:00:00.000Z";

const APP_ID = "100000000000000001";

const GUILD_ID = "200000000000000001";

const MEMBER_ID = "300000000000000001";

const TARGET_ID = "300000000000000002";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

const makeEnv = (db: D1Database, overrides: Partial<Env> = {}): Env => ({
  ...BOT_ENV_DEFAULTS,
  ...PROD_VARS,
  AH_FILES: new MemoryAuctionBucket(),
  DB: db,
  PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
  ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
  DISCORD_PUBLIC_KEY: "00".repeat(32),
  DISCORD_CLIENT_SECRET: "synthetic-client-secret",
  DISCORD_APPLICATION_ID: APP_ID,
  DISCORD_GUILD_ID: GUILD_ID,
  DISCORD_BOT_TOKEN: "synthetic-bot-token",
  DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
  DISCORD_APPLICATIONS_CHANNEL_ID: "400000000000000001",
  DISCORD_APPLY_CHANNEL_ID: "400000000000000002",
  DISCORD_TRIAL_ROLE_ID: "400000000000000003",
  DISCORD_RAID_CHANNEL_ID: "400000000000000004",
  DISCORD_REVIEW_CHANNEL_ID: "400000000000000005",
  DISCORD_OFFICERS_CHANNEL_ID: "400000000000000006",
  DISCORD_BOT_LOG_CHANNEL_ID: "400000000000000007",
  FILES: { async get() { return null; } },
  FORM_SECRET: "synthetic-form-secret-at-least-32-chars",
  JOBS: { async send() {} },
  JOBS_DLQ_NAME: "tiger-team-jobs-dlq",
  AI: { async run() { throw new Error("unexpected AI"); } },
  AI_GATEWAY_NAME: "local",
  AI_REVIEW_MODEL: "local",
  ...overrides,
});

const wrapPrepare = (
  db: D1Database,
  intercept: (sql: string, stmt: D1PreparedStatement) => D1PreparedStatement,
): D1Database => {
  const base: D1Database = {
    prepare: sql => intercept(sql, db.prepare(sql)),
  };

  if (db.batch !== undefined) {
    const batch = db.batch.bind(db);

    return { ...base, batch };
  }

  return base;
};

test("guild-roster.ts:123 maps MemberKeyStoreError on recordGuildRosterOutcome to plain Error at maintenance entry", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const errorSpy = t.mock.method(console, "error", () => {});

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Beta', 'raider', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', ?, ?, 'main', ?)").run(MEMBER_ID, sha256("tok-1"), NOW);
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev-1', 'dev-1', 'inst-1', 1, 'guild_roster', ?, ?, 1, ?)").run(
    Math.floor(Date.parse(NOW) / 1000),
    JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Alpha"] }),
    NOW,
  );

  const synthetic = new MemberKeyStoreError({ operation: "member-key.recordGuildRosterOutcome", reason: "synthetic outcome fault" });

  const db = wrapPrepare(d1, (sql, stmt) => {
    if (!sql.includes("INSERT INTO guild_roster_events")) return stmt;

    return failingD1(() => synthetic).prepare(sql);
  });

  await run(db, runAddonSettlementMaintenance(makeEnv(db), NOW));

  const entries = errorSpy.mock.calls.map(call => JSON.parse(String(call.arguments[0] ?? "")));
  const rosterLog = entries.find(entry => entry.event === "guild_roster");

  assert.deepEqual(rosterLog, { event: "guild_roster", outcome: "failure", error: "unknown" });
});

test("guild-roster.ts:129 maps RosterNameStoreError on reconcileRosterNames to plain Error at maintenance entry", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  const errorSpy = t.mock.method(console, "error", () => {});

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Alpha', 'officer', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', ?, ?, 'main', ?)").run(MEMBER_ID, sha256("tok-2"), NOW);
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev-2', 'dev-1', 'inst-1', 1, 'guild_roster', ?, ?, 1, ?)").run(
    Math.floor(Date.parse(NOW) / 1000),
    JSON.stringify({ kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Alpha"] }),
    NOW,
  );
  database.prepare("INSERT INTO guild_roster_events (event_id, outcome, decided_at) VALUES ('ev-2', 'applied', ?)").run(NOW);
  database.prepare("INSERT INTO guild_roster_scan (id, scan_at, event_id, reconciled_event_id) VALUES (1, ?, 'ev-2', NULL)").run(Math.floor(Date.parse(NOW) / 1000));

  const dbWithoutBatch: D1Database = { prepare: sql => d1.prepare(sql) };

  await run(dbWithoutBatch, runAddonSettlementMaintenance(makeEnv(dbWithoutBatch), NOW));

  const entries = errorSpy.mock.calls.map(call => JSON.parse(String(call.arguments[0] ?? "")));
  const rosterLog = entries.find(entry => entry.event === "guild_roster");

  assert.deepEqual(rosterLog, {
    event: "guild_roster",
    outcome: "failure",
    error: "unknown",
  });
});

test("domain/addon-sync.ts:78 maps MemberKeyStoreError on isMemberKeyLive to plain Error", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const keyHash = sha256("update-key-1");

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Beta', 'raider', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO addon_update_keys (key_hash, member_id, install_name, created_at) VALUES (?, ?, 'main', ?)").run(keyHash, MEMBER_ID, NOW);

  const db = wrapPrepare(d1, (sql, stmt) => {
    if (!sql.includes("AS live")) return stmt;

    const emptyRow: D1PreparedStatement = {
      bind: () => emptyRow,
      first: async () => null,
      all: async <T extends object>() => {
        const results: T[] = [];

        return { results };
      },
      run: async (): Promise<D1Result> => ({ results: [], success: true, meta: { changes: 0, last_row_id: 0 } }),
    };

    return emptyRow;
  });

  await assert.rejects(
    () => run(db, syncAddonCrafts(undefined, { memberId: MEMBER_ID, keyHash }, { operations: [] }, NOW)),
    error => error instanceof Error && error.message === "Member key check returned no row",
  );
});

test("index.ts entry error classes preserve plain Error mappings for public, preparation, members, jobs, and model usage", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const publicFault = new PublicStoreError({ operation: "public.publicRoster", reason: "Actor member_id is required" });
  const transport = withDiscordGlobalLimit(async () => new Response("{}", { status: 200 }), createDiscordGlobalLimit());

  const brokenPublicRosterDb = wrapPrepare(d1, (sql, stmt) => {
    if (!sql.includes("FROM members")) return stmt;

    return failingD1(() => publicFault).prepare(sql);
  });

  await assert.rejects(
    () => run(brokenPublicRosterDb, runWelcomeBoard(makeEnv(brokenPublicRosterDb), NOW, transport)),
    error => error instanceof Error && error.message === "Actor member_id is required",
  );

  const publicResponse = await handleRequest(new Request("https://tigerteam.gg/public/roster.json"), makeEnv(brokenPublicRosterDb), { waitUntil() {} }, undefined, async () => new Response("{}", { status: 200 }), () => new Date(NOW));
  assert.equal(publicResponse.status, 503);
  assert.deepEqual(await publicResponse.json(), { error: "The bot didn't get an answer. Try again in a minute." });

  const prepFault = new PreparationStoreError({ operation: "preparation.findOwnBoss", code: "batch_required", reason: "D1 batch is required for preparation" });

  const brokenPrepDb = wrapPrepare(d1, sql => failingD1(() => prepFault).prepare(sql));

  await assert.rejects(
    () => run(brokenPrepDb, handlePreparationCommand({
      id: "cmd-1",
      token: "tok-1",
      name: "ready",
      path: ["ready"],
      actorId: MEMBER_ID,
      channelId: "400000000000000004",
      values: new Map([["boss", "Patchwerk"]]),
      users: {},
    }, { env: makeEnv(brokenPrepDb), context: { waitUntil() {} }, transport, now: NOW })),
    error => error instanceof Error && error.message === "D1 batch is required for preparation",
  );

  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'GM', 'gm', ?)").run(MEMBER_ID, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Target', 'member', ?)").run(TARGET_ID, NOW);

  const dbWithoutBatch: D1Database = { prepare: sql => d1.prepare(sql) };

  await assert.rejects(
    () => run(dbWithoutBatch, setRank({ member_id: MEMBER_ID }, {
      memberId: TARGET_ID,
      displayName: "Target",
      rank: "raider",
      duties: [],
      now: NOW,
      characterName: "Test Hero",
      className: "warrior",
      raidRole: "tank",
    })),
    error => error instanceof Error && error.message === "Rank and character changes need a D1 batch",
  );

  const signer = await createInteractionSigner();

  const signedRankRequest = await signer.sign({
    id: "500000000000000001",
    type: 2,
    application_id: APP_ID,
    guild_id: GUILD_ID,
    channel_id: "400000000000000006",
    token: "tok-rank",
    member: { user: { id: MEMBER_ID, username: "GM" } },
    data: {
      name: "officer",
      options: [{
        type: 2,
        name: "members",
        options: [{
          type: 1,
          name: "rank",
          options: [
            { name: "member", type: 6, value: TARGET_ID },
            { name: "rank", type: 3, value: "raider" },
            { name: "name", type: 3, value: "Test Hero" },
            { name: "class", type: 3, value: "warrior" },
            { name: "role", type: 3, value: "tank" },
          ],
        }],
      }],
      resolved: { users: { [TARGET_ID]: { id: TARGET_ID, username: "Target" } } },
    },
  });

  const pending: Promise<unknown>[] = [];
  const followups: string[] = [];

  const rankReply = await handleRequest(
    signedRankRequest,
    makeEnv(dbWithoutBatch, { DISCORD_PUBLIC_KEY: signer.publicKey }),
    { waitUntil(promise) { pending.push(promise); } },
    undefined,
    async (_input, init) => {
      followups.push(String(init?.body ?? ""));

      return new Response("{}", { status: 200 });
    },
    () => new Date(NOW),
  );

  assert.equal(rankReply.status, 200);
  assert.deepEqual(await rankReply.json(), { type: 5, data: { flags: 64 } });
  await Promise.all(pending);
  assert.equal(followups.length, 1);
  assert.deepEqual(JSON.parse(followups[0] ?? "{}"), {
    content: "The bot didn't get an answer. Try again in a minute.",
    allowed_mentions: { parse: [] },
  });

  const emptyActorEnv = makeEnv(d1, { DISCORD_APPLICATION_ID: "" });

  await assert.rejects(
    () => withTestStores(emptyActorEnv, stores => settleExpiredJobs(emptyActorEnv, NOW, transport, stores)),
    error => error instanceof Error && error.message === "actor.member_id must not be empty",
  );

  const usageCause = new RangeError("synthetic model usage fault");

  const brokenUsageDb = wrapPrepare(d1, sql => failingD1(() => usageCause).prepare(sql));

  await assert.rejects(
    () => run(
      brokenUsageDb,
      modelUsagePort.recordUsage("2026-12-18", "test", 1, 1),
    ),
    error => error === usageCause,
  );
});

test("shared store error adapters map matching causes to plain Error and preserve foreign causes by identity", async () => {
  const cases = [
    {
      name: "mapLootRecordsError",
      mapper: mapLootRecordsError,
      operation: "loot-records.record",
      matching: new LootRecordsStoreError({ code: "batch_required", reason: "loot batch missing" }),
      expectedMessage: "loot batch missing",
      foreign: new GearStoreError({ code: "invalid_text", reason: "wrong store" }),
    },
    {
      name: "mapBountyError",
      mapper: mapBountyError,
      operation: "bounty.joinRun",
      matching: new BountyStoreError({ operation: "bounty.inner", reason: "bounty batch missing" }),
      expectedMessage: "bounty batch missing",
      foreign: new RoleStoreError({ operation: "role.inner", reason: "wrong store" }),
    },
    {
      name: "mapRoleError",
      mapper: mapRoleError,
      operation: "role.runFoundingRanksPass",
      matching: new RoleStoreError({ operation: "role.inner", reason: "role batch missing" }),
      expectedMessage: "role batch missing",
      foreign: new BountyStoreError({ operation: "bounty.inner", reason: "wrong store" }),
    },
    {
      name: "mapGearError",
      mapper: mapGearError,
      operation: "gear.recordLoot",
      matching: new GearStoreError({ code: "batch_required", reason: "gear batch missing" }),
      expectedMessage: "gear batch missing",
      foreign: new LootRecordsStoreError({ code: "invalid_actor", reason: "wrong store" }),
    },
  ] as const;

  for (const item of cases) {
    const matchingInput = new D1Failed({ operation: item.operation, cause: item.matching });
    const mapped = item.mapper(matchingInput);

    assert.notEqual(mapped, matchingInput, `${item.name} returns a new D1Failed for matching cause`);
    assert.equal(mapped.operation, item.operation, `${item.name} preserves outer operation`);
    assert.ok(mapped.cause instanceof Error, `${item.name} wraps matching cause in plain Error`);
    assert.equal(Object.getPrototypeOf(mapped.cause), Error.prototype, `${item.name} uses plain Error prototype`);
    assert.equal(mapped.cause.message, item.expectedMessage, `${item.name} preserves error text`);

    const foreignTagged = new D1Failed({ operation: item.operation, cause: item.foreign });
    assert.equal(item.mapper(foreignTagged), foreignTagged, `${item.name} returns foreign tagged cause by identity`);

    const foreignPlain = new D1Failed({ operation: item.operation, cause: new RangeError("foreign") });
    assert.equal(item.mapper(foreignPlain), foreignPlain, `${item.name} returns foreign plain Error by identity`);
  }

  const unusedDb = failingD1(() => new Error("unused"));

  const prepCause = new PreparationStoreError({
    operation: "preparation.inner",
    code: "batch_required",
    reason: "prep batch missing",
  });

  const matchingPrep = new D1Failed({ operation: "preparation.outer", cause: prepCause });
  const mappedPrep = await run(unusedDb, Effect.flip(withPrep(() => Effect.fail(matchingPrep))));

  assert.notEqual(mappedPrep, matchingPrep);
  assert.equal(mappedPrep.operation, "preparation.outer");
  assert.ok(mappedPrep.cause instanceof Error);
  assert.equal(Object.getPrototypeOf(mappedPrep.cause), Error.prototype);
  assert.equal(mappedPrep.cause.message, "prep batch missing");

  const foreignPrep = new D1Failed({ operation: "preparation.outer", cause: new TypeError("foreign prep") });
  const unmappedPrep = await run(unusedDb, Effect.flip(withPrep(() => Effect.fail(foreignPrep))));

  assert.equal(unmappedPrep, foreignPrep);
});
