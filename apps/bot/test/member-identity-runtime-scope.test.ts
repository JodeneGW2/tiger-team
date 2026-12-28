import { workerEnv } from "./scheduled-env.ts";
import * as Predicate from "effect/Predicate";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { countD1, openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runAddonSettlementMaintenance } from "../src/addon-api.ts";
import { runGuildCrafts } from "../src/cartridges/guild-crafts/runtime.ts";
import { guildFactsTool } from "../src/agent-guild-facts.ts";
import { run, withTestStores, runWithStores, runPure } from "./run-effect.ts";
import { runSetMyCharacterSpec } from "../src/agent-specs.ts";
import { runGuildTimeOff } from "../src/agent-time-off.ts";
import { runAwayFile } from "../src/away-file-action.ts";
import { runAwayRemove } from "../src/away-remove-action.ts";
import { characterReadToken } from "../src/character-read-token.ts";
import { assignCrew, crewCommand } from "../src/crew.ts";
import { memberReport } from "../src/discord-report.ts";
import { routeDiscordToFake } from "../src/e2e-stage.ts";
import { runFoundingRanks } from "../src/founding-ranks.ts";
import { processGuildRosters } from "../src/guild-roster.ts";
import worker, { handleRequest, type Env } from "../src/index.ts";
import { handleMemberCommand } from "../src/member-commands.ts";
import { runMemberRoleSync } from "../src/member-role-sync.ts";
import { runMemberSync, serverMemberIds } from "../src/member-sync.ts";
import { runOfficerDigest } from "../src/officer-digest.ts";
import { runProfileSettings } from "../src/profile-settings-action.ts";
import { runRoleReconciliation } from "../src/role-reconciliation.ts";
import { handleSeatsCommand } from "../src/seats-command.ts";
import { MemberKeyStore, MemberKeyStoreError } from "../src/stores/member-key-store.ts";
import { PublicStore, PublicStoreError } from "../src/stores/public-store.ts";
import { RosterNameStore, RosterNameStoreError } from "../src/stores/roster-name-store.ts";
import { TalentStore } from "../src/stores/talent-store.ts";
import { applyMemberCrafts, searchGuildCrafts } from "../src/domain/addon-crafts.ts";
import { craftHash } from "../src/stores/craft-format.ts";
import { awayList, characterAdd, memberProfile, setProfileSettings } from "../src/domain/member-commands.ts";
import { readGuildTimeOff, setRank } from "../src/domain/members.ts";
import { sha256Hex } from "../src/sha256-hex.ts";
import { CLASS_IDS, MEMBER_ROLE_SETTINGS, RAID_IDS } from "./member-role-fixtures.ts";
import { patchbotFixture } from "./patchbot-fixture.ts";
import { trackAllStores } from "./store-runtime-tracker.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const NOW_SEC = Math.floor(Date.parse(NOW) / 1000);

function makeEnv(d1: D1Database, sent: string[] = []): Env {
  return {
    ...workerEnv(d1, sent),
    DISCORD_MENTION_HOOK_SECRET: "synthetic-mention-secret",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
  };
}

function seedRoster(database: ReturnType<typeof openMigratedDatabase>["database"], keyHash: string) {
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m1', 'Alpha', 'officer', ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES ('m2', 'Beta', 'raider', ?)").run(NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, 'm1', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (2, 'm2', 'Bryn', 'Ash', 'mage', 'frost', 'ranged', 1)").run();
  database.prepare("INSERT INTO addon_update_keys (member_id, key_hash, install_name, created_at) VALUES ('m1', ?, 'pc', ?)").run(keyHash, NOW);
}

function plainError<R>(program: Effect.Effect<unknown, { readonly cause: unknown }, R>): Error {
  assert.ok(Exit.isExit(program) && Exit.isFailure(program));
  const found = Cause.findErrorOption(program.cause);

  assert.ok(Option.isSome(found));
  assert.ok(Predicate.hasProperty(found.value, "cause") && found.value.cause instanceof Error);

  return found.value.cause;
}

test("addon craft and talent sync open 0 runtimes on rejected requests and 1 runtime on multi-item requests", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });

  const rawKey = "a".repeat(64);
  const keyHash = await sha256Hex(rawKey);
  seedRoster(database, keyHash);
  const env = makeEnv(d1);
  const tracker = trackAllStores(t);
  const clock = () => new Date(NOW);
  const ctx = { waitUntil() {} };

  const unauthCraft = await handleRequest(new Request("https://tigerteam.gg/api/addon/crafts/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operations: [] }),
  }), env, ctx, undefined, fetch, clock);

  assert.equal(unauthCraft.status, 401);
  tracker.assertAllReleased();

  const badTalent = await handleRequest(new Request("https://tigerteam.gg/api/addon/talents/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ observations: [] }),
  }), env, ctx, undefined, fetch, clock);

  assert.equal(badTalent.status, 400);
  tracker.assertAllReleased();

  const badCraft = await handleRequest(new Request("https://tigerteam.gg/api/addon/crafts/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ bad: true }),
  }), env, ctx, undefined, fetch, clock);

  assert.equal(badCraft.status, 400);
  tracker.assertAllReleased();

  const recipes = [{ recipe_name: "Greater Healing Potion", recipe_id: 1001, reagents: [{ name: "Briarthorn", count: 1 }] }];
  const bookOp = { op: "book" as const, character: "Alden Stone", profession: "alchemy", scanned_at: NOW_SEC, recipes, hash: craftHash({ op: "book", profession: "alchemy", recipes }) };
  const rankOp = { op: "rank" as const, character: "Alden Stone", profession: "alchemy", skill: 225, max_skill: 300, scanned_at: NOW_SEC, hash: craftHash({ op: "rank", profession: "alchemy", skill: 225, max_skill: 300 }) };

  const okCraft = await handleRequest(new Request("https://tigerteam.gg/api/addon/crafts/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({ operations: [rankOp, bookOp] }),
  }), env, ctx, undefined, fetch, clock);

  assert.equal(okCraft.status, 200);
  tracker.assertAllReleased();

  const okTalent = await handleRequest(new Request("https://tigerteam.gg/api/addon/talents/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${rawKey}` },
    body: JSON.stringify({
      observations: [
        { character: "Alden Stone", class: "warrior", scanned_at: NOW_SEC, active_group: 1, groups: [{ group: 1, trees: [{ name: "Arms", points: 31 }] }] },
        { character: "Bryn Ash", class: "mage", scanned_at: NOW_SEC, active_group: 1, groups: [{ group: 1, trees: [{ name: "Frost", points: 31 }] }] },
      ],
    }),
  }), env, ctx, undefined, fetch, clock);

  assert.equal(okTalent.status, 200);
  tracker.assertAllReleased();
});

test("rejected inputs and empty reads open 0 runtimes and preserve plain Error prototypes at Promise boundaries", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedRoster(database, "kh1");

  const tracker = trackAllStores(t);

  const zeroDb = countD1(d1);
  const emptyTalents = await zeroDb.measure(() => run(zeroDb, Effect.flatMap(TalentStore, store => store.forCharacters([]))));
  assert.deepEqual(emptyTalents.value, new Map());
  assert.deepEqual(emptyTalents.counts, { statements: 0, batches: 0 });
  tracker.assertAllReleased();

  const invalidOps = applyMemberCrafts({ memberId: "m1", keyHash: "kh1" }, [{ bad: true }], NOW, NOW_SEC);
  assert.ok(Exit.isExit(invalidOps) && Exit.isSuccess(invalidOps));
  assert.deepEqual(invalidOps.value, [{ index: 0, status: "rejected", reason: "invalid_content" }]);

  const emptyRequester = searchGuildCrafts({ requester: "", query: "Potion", limit: 5, now: NOW_SEC });
  assert.equal(plainError(emptyRequester).message, "requester must be identified");

  const noBatch: D1Database = { prepare: query => d1.prepare(query) };
  const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 1, names: ["Alden Stone"] };

  await assert.rejects(
    () => run(noBatch, Effect.flatMap(MemberKeyStore, store => store.applyGuildRoster({ eventId: "ev1", memberId: "m1", at: NOW_SEC, roster, now: NOW }))),
    error => error instanceof MemberKeyStoreError && error.message === "D1 batch is required for the guild roster review",
  );

  await assert.rejects(
    () => run(noBatch, Effect.flatMap(RosterNameStore, store => store.reconcileRosterNames(NOW))),
    error => error instanceof RosterNameStoreError && error.message === "D1 batch is required for reported characters",
  );

  const emptyStmt: ReturnType<D1Database["prepare"]> = {
    bind: () => emptyStmt,
    first: async () => null,
    all: async () => ({ results: [], success: true, meta: { changes: 0, last_row_id: 0 } }),
    run: async () => ({ results: [], success: true, meta: { changes: 0, last_row_id: 0 } }),
  };

  const emptyRowDb: D1Database = {
    prepare: () => emptyStmt,
  };

  await assert.rejects(
    () => run(emptyRowDb, Effect.flatMap(MemberKeyStore, store => store.isLive({ memberId: "m1", keyHash: "kh1" }))),
    error => error instanceof MemberKeyStoreError && error.message === "Member key check returned no row",
  );

  tracker.assertAllReleased();
});

test("officer digest, guildFactsTool named lookup, runGuildCrafts, and addon maintenance each open 1 runtime with due work", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedRoster(database, "kh1");

  database.prepare("INSERT INTO addon_seen_characters (member_id, name_key, name, class) VALUES ('m1', 'mystery alt', 'Mystery Alt', 'rogue')").run();
  database.prepare("INSERT INTO character_talents (character_id, class, scanned_at, active_group, groups, received_at) VALUES (1, 'warrior', ?, 1, '[{\"group\":1,\"trees\":[{\"name\":\"Arms\",\"points\":31}]}]', ?)").run(NOW_SEC, NOW);
  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', 'm1', 'tok1', 'pc', ?)").run(NOW);
  const roster = { kind: "guild_roster" as const, guild: "Tiger Team", count: 1, names: ["Alden Stone"] };
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC, JSON.stringify(roster), NOW);

  const sent: string[] = [];
  const env = makeEnv(d1, sent);
  const tracker = trackAllStores(t);

  database.prepare("INSERT INTO trial_reviews (member_id, created_at, updated_at) VALUES ('m1', ?, ?)").run(NOW, NOW);
  const digestId = await run(d1, runOfficerDigest(env, "2026-12-13T15:30:00.000Z"));
  assert.ok(digestId !== null);
  tracker.assertAllReleased();
  const parsed = JSON.parse(await runPure(effectTools(d1, guildFactsTool({ requester: "m1", now: NOW })).run(JSON.stringify({ topic: "members", query: "Alden" }))));
  assert.equal(parsed.matches.length, 1);
  tracker.assertAllReleased();

  const emptyCraft = runGuildCrafts({ memberId: "   ", now: NOW, input: { query: "Potion" } });
  assert.equal(Exit.isExit(emptyCraft), true);
  const emptyCraftCounted = countD1(d1);

  await assert.rejects(
    () => emptyCraftCounted.measure(() => run(emptyCraftCounted, emptyCraft)),
    error => error instanceof Error && error.message === "Guild crafts actor memberId must not be empty.",
  );
  assert.deepEqual(emptyCraftCounted.counts(), { statements: 0, batches: 0 });

  const deniedCraft = await run(env, runGuildCrafts({ memberId: "outsider", now: NOW, input: { query: "Potion" } }));
  assert.equal(deniedCraft.outcome, "refused");
  tracker.assertAllReleased();
  await run(env, runAddonSettlementMaintenance(env, NOW));
  tracker.assertAllReleased();
});

test("member commands and membership facades open 0 runtimes on rejected inputs and share 1 runtime in memberReport", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedRoster(database, "kh1");

  const tracker = trackAllStores(t);

  plainError(memberProfile({ member_id: "" }));
  plainError(awayList({ member_id: "   " }, { now: NOW }));
  const badTz = setProfileSettings({ member_id: "m1" }, { timezone: "Not/A_Zone" });
  assert.ok(Exit.isExit(badTz) && Exit.isSuccess(badTz));
  assert.deepEqual(badTz.value, { outcome: "invalid_timezone" });

  const badLease = characterAdd({ member_id: "m1" }, {
    firstName: "Alden",
    lastName: "Stone",
    className: "warrior",
    spec: "arms",
    role: "melee",
    now: NOW,
    runLease: { runId: "", owner: "", at: "" },
  });

  assert.ok(Exit.isExit(badLease) && Exit.isSuccess(badLease));
  assert.deepEqual(badLease.value, { outcome: "lease_lost" });
  plainError(readGuildTimeOff({ member_id: "" }, { fromDate: "2026-12-01", toDate: "2026-12-31" }));
  plainError(setRank({ member_id: "" }, { memberId: "m2", displayName: "Beta", rank: "raider", duties: [], now: NOW }));
  const selfRank = setRank({ member_id: "m1" }, { memberId: "m1", displayName: "Alpha", rank: "raider", duties: [], now: NOW });
  assert.ok(Exit.isExit(selfRank) && Exit.isSuccess(selfRank));
  assert.equal(selfRank.value, "self");

  const report = {
    title: "Bosses",
    subtitle: "Today",
    kind: "ComparisonTable" as const,
    source: "raid_log_summary" as const,
    stats: [],
    columns: [{ label: "Boss", format: "text" as const }, { label: "Pulls", format: "number" as const }],
    rows: [{ cells: ["First", 1] }],
  };

  database.prepare(`INSERT INTO bot_requests (message_id, requester_id, requester_tag, channel_id, request_text, created_at, request_day, state, reason, reply_id, answer_card)
    VALUES ('900000000000000001', 'm1', 'Alpha', '300000000000000001', 'attendance', ?, '2026-12-13', 'gated', 'answer', '800000000000000001', ?)`)
    .run(NOW, JSON.stringify(report));

  const loaded = await run(d1, memberReport("900000000000000001", "m1"));
  assert.ok(loaded !== null);
  tracker.assertAllReleased();
});

test("away, character, seats, and public entry points open 0 runtimes on rejected inputs and 1 runtime on valid work", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  seedRoster(database, "kh1");

  const env = makeEnv(d1);
  const tracker = trackAllStores(t);
  const clock = () => new Date(NOW);
  const ctx = { waitUntil() {} };

  const zeroDb = countD1(d1);
  await assert.rejects(
    () => run(zeroDb, Effect.flatMap(PublicStore, store => store.publicRoster({ member_id: "" }))),
    error => error instanceof PublicStoreError && error.message === "Actor member_id is required",
  );
  tracker.assertAllReleased();
  const invalidAwayFileProgram = runAwayFile({ memberId: "m2", source: "chat", now: NOW }, { bad: true });
  assert.equal(Exit.isExit(invalidAwayFileProgram), true);
  const invalidAwayFile = await run(zeroDb, invalidAwayFileProgram);
  assert.equal(invalidAwayFile.kind, "invalid");
  const invalidAwayRemoveProgram = runAwayRemove({ memberId: "m2", source: "chat" }, { bad: true });
  assert.equal(Exit.isExit(invalidAwayRemoveProgram), true);
  const invalidAwayRemove = await run(zeroDb, invalidAwayRemoveProgram);
  assert.equal(invalidAwayRemove.kind, "invalid");
  const invalidGuildTimeOffProgram = runGuildTimeOff({ memberId: "m1", now: NOW }, { extra: 1 });
  assert.equal(Exit.isExit(invalidGuildTimeOffProgram), true);
  const invalidGuildTimeOff = await run(zeroDb, invalidGuildTimeOffProgram);
  assert.equal(invalidGuildTimeOff.kind, "invalid");
  const invalidProfileProgram = runProfileSettings({ memberId: "m2", source: "chat" });
  assert.equal(Exit.isExit(invalidProfileProgram), true);
  const invalidProfile = await run(zeroDb, invalidProfileProgram);
  assert.equal(invalidProfile.kind, "invalid");
  const badSpecToken = await run(zeroDb, runSetMyCharacterSpec(env, { memberId: "m2", requestId: "r1", now: NOW, call: { id: "c1", rawArguments: "{}" } }, { characterId: 2, spec: "fire", role: "ranged", readToken: "bad" }));
  assert.equal(badSpecToken.kind, "refused");
  const invalidSeatsProgram = handleSeatsCommand({ id: "s1", name: "seats", path: ["seats"], actorId: "m1", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["role", "invalid"], ["classes", "Warrior"]]) }, { env: {}, now: NOW });
  assert.ok(Exit.isExit(invalidSeatsProgram));

  const invalidCharProgram = handleMemberCommand(
    { id: "c1", name: "character", path: ["character", "set"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["name", "OneWord"], ["class", "mage"], ["spec", "frost"]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  );

  assert.equal(Exit.isExit(invalidCharProgram), true);

  const invalidSurveyProgram = handleMemberCommand(
    { id: "c2", name: "profile", path: ["profile"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["surveys", "maybe"]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  );

  assert.equal(Exit.isExit(invalidSurveyProgram), true);

  const badZoneReply = await run(zeroDb, handleMemberCommand(
    { id: "c2b", name: "profile", path: ["profile"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["timezone", "Mars/Olympus"]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  ));

  assert.ok(badZoneReply !== null);
  assert.equal(badZoneReply.status, 200);

  const longZoneProgram = handleMemberCommand(
    { id: "c2c", name: "profile", path: ["profile"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["timezone", "a".repeat(65)]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  );

  assert.equal(Exit.isExit(longZoneProgram), true);
  const longZoneReply = await run(zeroDb, longZoneProgram);

  assert.ok(longZoneReply !== null);
  assert.equal(longZoneReply.status, 200);
  tracker.assertAllReleased();

  const filed = await run(d1, runAwayFile({ memberId: "m2", source: "chat", from: "2026-12-20", to: "2026-12-21", reason: "travel", now: NOW }));
  assert.equal(filed.kind, "applied");
  tracker.assertAllReleased();
  const readToken = await characterReadToken(env.FORM_SECRET, "m2", "r2", { id: 2, firstName: "Bryn", lastName: "Ash", className: "mage", spec: "frost", role: "ranged", isMain: true });
  const specUpdated = await run(env, runSetMyCharacterSpec(env, { memberId: "m2", requestId: "r2", now: NOW, call: { id: "c2", rawArguments: "{}" } }, { characterId: 2, spec: "fire", role: "ranged", readToken }));
  assert.equal(specUpdated.kind, "applied");
  tracker.assertAllReleased();
  await run(env, handleMemberCommand(
    { id: "c3", name: "character", path: ["character", "set"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["name", "Cora Vale"], ["class", "priest"], ["spec", "holy"]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  ));
  tracker.assertAllReleased();

  const validZoneReply = await run(env, handleMemberCommand(
    { id: "c3b", name: "profile", path: ["profile"], actorId: "m2", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["timezone", "America/Chicago"]]) },
    { env, context: ctx, transport: withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), now: NOW },
  ));

  assert.ok(validZoneReply !== null);
  assert.equal(validZoneReply.status, 200);
  tracker.assertAllReleased();
  await run(d1, handleSeatsCommand({ id: "s2", name: "seats", path: ["seats"], actorId: "m1", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["role", "tank"], ["classes", "Warrior, Paladin"]]) }, { env: {}, now: NOW }));
  tracker.assertAllReleased();

  for (const pathname of ["/public/roster.json", "/public/progress.json", "/public/loot.json", "/public/prized.json"]) {
    const response = await handleRequest(new Request(`https://tigerteam.gg${pathname}`), env, ctx, undefined, fetch, clock);
    assert.equal(response.status, 200);
    tracker.assertAllReleased();
  }
});

test("role, reconciliation, crew, and guild sync paths open 0 runtimes when skipped and 1 runtime with due work", async t => {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  t.mock.method(console, "log", () => {});

  const rankRoles = { officer: "100000000000000301", founding: "100000000000000302", raider: "100000000000000303", member: "100000000000000304", trial: "100000000000000305", reserve: "100000000000000306" };

  database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000001', 'Boss', 'gm', 0, ?)").run(NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000002', 'Alpha', 'trial', 1, ?)").run(NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, '100000000000000002', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();

  const base = {
    DB: d1,
    JOBS: { async send() {} },
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000005",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_GM_ROLE_ID: "100000000000000300",
    DISCORD_CLASS_ROLE_IDS: JSON.stringify(CLASS_IDS),
    DISCORD_RAID_ROLE_IDS: JSON.stringify(RAID_IDS),
    DISCORD_RANK_ROLE_IDS: JSON.stringify(rankRoles),
    DISCORD_TRIAL_ROLE_ID: "100000000000000305",
    DISCORD_RAIDER_ROLE_ID: "100000000000000303",
  };

  const tracker = trackAllStores(t);

  const skippedFounding = runFoundingRanks({}, NOW);
  assert.equal(Exit.isExit(skippedFounding), true);
  tracker.assertAllReleased();
  const skippedRoleSync = runMemberRoleSync({ DISCORD_GUILD_ID: base.DISCORD_GUILD_ID, DISCORD_BOT_TOKEN: "tok" }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
  assert.ok(Exit.isExit(skippedRoleSync));
  const invalidCrew = crewCommand({ id: "cr1", name: "crew", path: ["crew"], actorId: "100000000000000001", channelId: "ch1", guildId: "g1", token: "t", users: {}, values: new Map([["crew", "invalid"]]) }, base, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
  assert.ok(Exit.isExit(invalidCrew));
  const emptyMembers = await run(d1, serverMemberIds(base, withDiscordGlobalLimit(async () => Response.json([]), createDiscordGlobalLimit())));
  assert.equal(emptyMembers, null);
  const failedMembers = await run(d1, serverMemberIds(base, withDiscordGlobalLimit(async () => new Response(null, { status: 500 }), createDiscordGlobalLimit())));
  assert.equal(failedMembers, null);

  const okFetch: typeof fetch = async (input, init) => {
    const url = String(input);

    if (url.includes("/members?")) {
      return Response.json([
        { user: { id: "100000000000000001", username: "Boss" } },
        { user: { id: "100000000000000002", username: "Alpha" } },
      ]);
    }

    if (init?.method === "PUT" || init?.method === "DELETE" || init?.method === "PATCH") return new Response(null, { status: 204 });

    if (url.endsWith("/members/100000000000000001")) return Response.json({ roles: ["100000000000000300"], user: { username: "Boss" } });

    return Response.json({ roles: [CLASS_IDS["warrior"], RAID_IDS.melee, rankRoles.raider, rankRoles.founding], user: { username: "Alden Stone" } });
  };

  database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev1', '100000000000000001', 'tok1', 'pc', ?)").run(NOW);
  const roster = { kind: "guild_roster", guild: "Tiger Team", count: 1, names: ["Alden Stone"] };
  database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, received_at) VALUES ('ev1', 'dev1', 'inst1', 1, 'guild_roster', ?, ?, 1, ?)").run(NOW_SEC, JSON.stringify(roster), NOW);

  await withTestStores(d1, async stores => {
    await runWithStores(stores, runFoundingRanks(base, NOW));
    await runWithStores(stores, assignCrew(base, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()), { actorId: "100000000000000001", memberId: "100000000000000002", crew: "onyx", key: "ck1", now: NOW }));
    await runWithStores(stores, runMemberRoleSync(base, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()), null));
    await runWithStores(stores, runRoleReconciliation(base, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit()), () => Date.parse(NOW)));
    await runWithStores(stores, runMemberSync(base, NOW, withDiscordGlobalLimit(okFetch, createDiscordGlobalLimit())));
    await runWithStores(stores, processGuildRosters(base, NOW));
  });

  tracker.assertAllReleased();
});

test("worker.scheduled shares one tick runtime across role, reconciliation, and guild sync stores with due work", async t => {
  const at = patchbotFixture();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; at.close(); });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});

  const tickNow = "2026-12-13T15:30:00.000Z";
  const tickMs = Date.parse(tickNow);
  const old = "2026-12-13T14:00:00.000Z";

  at.database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000001', 'Boss', 'gm', 0, ?)").run(old);
  at.database.prepare("INSERT INTO members (id, display_name, rank, founding, joined_at) VALUES ('100000000000000002', 'Alpha', 'trial', 1, ?)").run(old);
  at.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, '100000000000000002', 'Alden', 'Stone', 'warrior', 'arms', 'melee', 1)").run();

  const sent: string[] = [];

  const env: Env = {
    ...makeEnv(at.env.DB, sent),
    ...at.env,
    ...MEMBER_ROLE_SETTINGS,
    DISCORD_GUILD_ID: "200000000000000001",
    DISCORD_BOT_LOG_CHANNEL_ID: "300000000000000006",
    DISCORD_OFFICERS_CHANNEL_ID: "300000000000000004",
    DISCORD_TRIAL_ROLE_ID: "100000000000000305",
    DISCORD_RAIDER_ROLE_ID: "100000000000000303",
    DISCORD_GM_ROLE_ID: PROD_VARS.DISCORD_GM_ROLE_ID,
    DISCORD_RANK_ROLE_IDS: PROD_VARS.DISCORD_RANK_ROLE_IDS,
    DISCORD_DUTY_ROLE_IDS: PROD_VARS.DISCORD_DUTY_ROLE_IDS,
    PUBLIC_SITE_ORIGIN: "https://scheduled.test",
  };

  const discordFetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = input instanceof Request ? input.method : (init?.method ?? "GET");

    if (method === "GET" && url.includes("/members?")) {
      return Response.json([
        { user: { id: "100000000000000001", username: "Boss" } },
        { user: { id: "100000000000000002", username: "Alpha" } },
      ]);
    }

    if (method === "GET" && url.endsWith("/members/100000000000000001")) {
      return Response.json({ roles: [PROD_VARS.DISCORD_GM_ROLE_ID], user: { username: "Boss" } });
    }

    if (method === "GET" && url.endsWith("/members/100000000000000002")) {
      return Response.json({ roles: [CLASS_IDS["warrior"], RAID_IDS.melee], user: { username: "Alden Stone" } });
    }

    if (method === "PUT" || method === "DELETE" || method === "PATCH") {
      return new Response(null, { status: 204 });
    }

    return at.transport(input, init);
  };

  routeDiscordToFake({ PUBLIC_SITE_ORIGIN: env.PUBLIC_SITE_ORIGIN, DISCORD_FAKE: { fetch: discordFetch } });
  const tracker = trackAllStores(t);

  await worker.scheduled({ scheduledTime: tickMs }, env);

  assert.equal(at.database.prepare("SELECT COUNT(*) AS n FROM guild_members_seen").get()?.["n"], 2);
  assert.ok(Number(at.database.prepare("SELECT last_slot FROM member_reconciliation WHERE id = 1").get()?.["last_slot"] ?? 0) > 0);
  assert.equal(at.database.prepare("SELECT rank FROM members WHERE id = '100000000000000002'").get()?.["rank"], "raider");
  assert.equal(
    at.database.prepare("SELECT value FROM settings WHERE key = 'tick:role reconciliation'").get()?.["value"],
    tickNow,
  );
  tracker.assertAllReleased();
});
