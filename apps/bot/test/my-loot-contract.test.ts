import assert from "node:assert/strict";
import * as quartermasterDomain from "../src/domain/quartermaster.ts";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import { checkMemberCatalog, fakeDbReturning, observeMemberReads, type MemberReadHooks } from "./member-read-fixture.ts";
import { readMemberStanding } from "../src/domain/quartermaster.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { withSkillPointer } from "../src/agent-catalog.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { myLootServices } from "../src/loot-commands.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput, RequestTime, runEffect } from "../src/capabilities/contract.ts";
import { LootCaller, LootStanding, myLoot } from "../src/capabilities/loot.ts";
import { NOT_ACTIVE, SEASON_NOT_STARTED, myLootContract, type MyLootOutput } from "../src/capabilities/loot-contracts.ts";
import { deferCommandReply, type CommandContext, type CommandInput } from "../src/command-context.ts";
import { routeCommand } from "../src/command-routes.ts";
import { prepareLootCommand } from "../src/loot-commands.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, type WithDbContext, runPrepared, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-17T03:00:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const GM = "540000000000000001";

const OFFICER = "540000000000000002";

const RAIDER = "540000000000000003";

const RECRUIT = "540000000000000004";

const NEWCOMER = "540000000000000005";

const FUTURE_TRIAL = "540000000000000006";

const DEMOTED = "540000000000000007";

const SOCIAL = "540000000000000008";

const DEPARTED = "540000000000000009";

const UNKNOWN = "540000000000000099";

const DISCORD_NOT_ACTIVE = "This command is for active members.";

const DISCORD_NO_SEASON = "The loot season hasn't started.";

const DISCORD_FAILED = "The bot didn't get an answer. Try again in a minute.";

const CHAT_EMPTY_NOTE = "The caller joins each ledger at the back when they first claim.";

const DISCORD_EMPTY_NOTE = "You join each ledger at the back when you first claim.";

const myLootLedgerSchema = Schema.Struct({
  ledger: Schema.Literals(["ordinary", "prized", "offspec"]),
  credit: Schema.String,
  turn: Schema.Int,
  of: Schema.Int,
});

const myLootReplySchema = Schema.Struct({
  season: Schema.String,
  qualified: Schema.Boolean,
  creditedRaids: Schema.Int,
  qualifiesAfterRaids: Schema.Int,
  ledgers: Schema.Array(myLootLedgerSchema),
  note: Schema.optional(Schema.String),
});

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const discordReplySchema = Schema.Struct({
  type: Schema.Literal(4),
  data: Schema.Struct({
    content: Schema.String,
    flags: Schema.Literal(64),
    allowed_mentions: Schema.Struct({
      parse: Schema.Tuple([]),
    }),
  }),
});

const isStandingQuery = (query: string) => /\bFROM\s+(?:qm_seasons|qm_accounts|attendance|raid_bench_marks)\b/iu.test(query)
    || /\bJOIN\s+qm_seasons\b/iu.test(query)
    || /\bFROM\s+members\b[\s\S]*\brank\s+IN\b/iu.test(query);

const wrapDb = (base: D1Database, hooks?: MemberReadHooks) => observeMemberReads(base, isStandingQuery, hooks);

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");
  insertMember.run(GM, "Leader Alias", "gm", JOINED, null);
  insertMember.run(OFFICER, "Bram Alias", "officer", JOINED, null);
  insertMember.run(RAIDER, "Alder Alias", "raider", JOINED, null);
  insertMember.run(RECRUIT, "Garrick Alias", "raider", JOINED, null);
  insertMember.run(NEWCOMER, "Rowan Alias", "trial", "2026-10-10T00:00:00.000Z", null);
  insertMember.run(FUTURE_TRIAL, "Later Alias", "trial", "2026-12-20T00:00:00.000Z", null);
  insertMember.run(DEMOTED, "Demoted Alias", "member", JOINED, null);
  insertMember.run(SOCIAL, "Lark Alias", "member", JOINED, null);
  insertMember.run(DEPARTED, "Vesper Alias", "raider", JOINED, "2026-12-01T00:00:00.000Z");

  let nextRaidId = 0;

  const addRaid = (options: {
    readonly startsAt: string;
    readonly endsAt: string;
    readonly status?: string;
    readonly isOptional?: number;
    readonly heldUntil?: string | null;
  }): number => {
    nextRaidId += 1;
    database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, is_optional, held_until) VALUES (?, ?, ?, 'Karazhan', 10, ?, ?, ?)")
      .run(nextRaidId, options.startsAt, options.endsAt, options.status ?? "done", options.isOptional ?? 0, options.heldUntil ?? null);

    return nextRaidId;
  };

  const addAttendance = (raidId: number, memberId: string, status: string, minutes: number | null, spans: string | null = null): void => {
    database.prepare("INSERT INTO attendance (raid_id, member_id, status, minutes, spans, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(raidId, memberId, status, minutes, spans, OFFICER, NOW);
  };

  const addBench = (raidId: number, memberId: string, fromMinute: number, toMinute: number): void => {
    database.prepare("INSERT INTO raid_bench_marks (raid_id, member_id, from_minute, to_minute, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(raidId, memberId, fromMinute, toMinute, OFFICER, NOW);
  };

  const addSeason = (id: number, name: string, status: "open" | "closed" = "open"): void => {
    database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (?, ?, ?, 'fixed-seed', ?, '2026-09-01T00:00:00.000Z', '{}')")
      .run(id, name, status, GM);
  };

  const setAccount = (seasonId: number, ledger: "ordinary" | "prized" | "offspec", memberId: string, num: string, den: string, turn: number): void => {
    database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (?, ?, ?, ?, ?, ?)")
      .run(seasonId, ledger, memberId, num, den, turn);
  };

  return {
    database,
    d1,
    close: () => database.close(),
    addRaid,
    addAttendance,
    addBench,
    addSeason,
    setAccount,
  };
}

function myLootTool(db: D1Database, requester: string, now = NOW) {
  // SAFETY: synthetic RequestEnv supplies only the D1 binding read by my_loot.
  const env = { DB: db } as WithDb<RequestEnv>;

  return {
    run: async (args: string) => {
      const tool = (effectTools(db, lootGearTools(env, { requester, requestId: "synthetic-my-loot", now }))).find(entry => entry.definition.function.name === "my_loot");

      assert.ok(tool, "my_loot tool must exist");

      return runPure(tool.run(args));
    },
  };
}

function commandContext(db: D1Database, now = NOW): WithDbContext<CommandContext> {
  // SAFETY: synthetic CommandEnv supplies only the D1 binding read by handleLootCommand.
  const env = { DB: db } as WithDb<CommandContext["env"]>;

  return {
    env,
    context: { waitUntil: () => {} },
    transport: withDiscordGlobalLimit(() => Promise.reject(new Error("unexpected transport call")), createDiscordGlobalLimit()),
    now,
  };
}

async function routeMyLoot(db: D1Database, actorId: string, now: string) {
  const menu: CommandInput = {
    id: "810000000000000001",
    actorId,
    token: "synthetic-token",
    channelId: "810000000000000002",
    guildId: GUILD_ID,
    name: "loot",
    path: ["loot", "me"],
    values: new Map(),
    users: {},
  };

  const routed = await runTestEffect(db, routeCommand(menu, now));

  assert.equal(routed.name, "qm");
  assert.deepEqual(routed.path, ["qm", "me"]);

  return routed;
}

async function runDiscordMyLoot(db: D1Database, actorId: string, now = NOW) {
  const routed = await routeMyLoot(db, actorId, now);
  const response = await runPrepared((commandContext(db, now)).env, prepareLootCommand(routed, commandContext(db, now)));

  assert.ok(response !== null, "handleLootCommand must handle qm me");

  return Schema.decodeUnknownSync(discordReplySchema, strictFields)(await response.json());
}

test("baseline: my_loot and /loot me match across no-season, closed-season, fractional credit, turns, hidden ledgers, and credited raids", async t => {
  const world = seedWorld();
  t.after(world.close);

  assert.equal(await myLootTool(world.d1, RAIDER).run("{}"), JSON.stringify({ season: null, message: SEASON_NOT_STARTED }));
  assert.equal((await runDiscordMyLoot(world.d1, RAIDER)).data.content, DISCORD_NO_SEASON);

  world.addSeason(1, "Season 0", "closed");
  world.setAccount(1, "ordinary", RAIDER, "5", "1", 1);

  assert.equal(await myLootTool(world.d1, RAIDER).run("{}"), JSON.stringify({ season: null, message: SEASON_NOT_STARTED }));
  assert.equal((await runDiscordMyLoot(world.d1, RAIDER)).data.content, DISCORD_NO_SEASON);

  world.addSeason(2, "Season 1", "open");
  const initialRoster = [GM, DEPARTED, OFFICER, DEMOTED, RAIDER, RECRUIT] as const;

  for (const [index, id] of initialRoster.entries()) {
    for (const ledger of ["ordinary", "prized", "offspec"] as const) {
      const turn = index + 1;
      world.setAccount(2, ledger, id, "0", "1", turn);
    }
  }

  world.database.prepare("UPDATE qm_accounts SET credit_num = '2', credit_den = '6' WHERE season_id = 2 AND ledger = 'ordinary' AND member_id = ?").run(RAIDER);
  world.database.prepare("UPDATE qm_accounts SET credit_num = '-3', credit_den = '4', turn = 12 WHERE season_id = 2 AND ledger = 'prized' AND member_id = ?").run(RAIDER);
  world.database.prepare("UPDATE qm_accounts SET credit_num = '2', credit_den = '1' WHERE season_id = 2 AND ledger = 'offspec' AND member_id = ?").run(RAIDER);

  for (let day = 1; day <= 4; day += 1) {
    const raidId = world.addRaid({ startsAt: `2026-10-0${day}T18:00:00.000Z`, endsAt: `2026-10-0${day}T20:00:00.000Z` });
    world.addAttendance(raidId, RAIDER, "present", 60);
    world.addAttendance(raidId, OFFICER, "present", 60);
    world.addAttendance(raidId, RECRUIT, "late", 90);
  }

  const overlapA = world.addRaid({ startsAt: "2026-10-10T18:00:00.000Z", endsAt: "2026-10-10T20:00:00.000Z" });
  const overlapB = world.addRaid({ startsAt: "2026-10-10T18:00:00.000Z", endsAt: "2026-10-10T20:00:00.000Z" });
  const startSec = Math.floor(Date.parse("2026-10-10T18:00:00.000Z") / 1000);
  world.addAttendance(overlapA, RAIDER, "present", 30, JSON.stringify([[startSec, startSec + 1800]]));
  world.addAttendance(overlapB, RAIDER, "present", 30, JSON.stringify([[startSec + 1800, startSec + 3600]]));
  world.addAttendance(overlapA, OFFICER, "present", null);
  world.addAttendance(overlapB, OFFICER, "present", null);

  const mixedRaid = world.addRaid({ startsAt: "2026-10-12T18:00:00.000Z", endsAt: "2026-10-12T20:00:00.000Z" });
  world.addAttendance(mixedRaid, RAIDER, "left_early", 30);
  world.addBench(mixedRaid, RAIDER, 30, 60);

  world.addAttendance(mixedRaid, RECRUIT, "left_early", 30);
  world.addBench(mixedRaid, RECRUIT, 15, 45);

  const optionalRaid = world.addRaid({ startsAt: "2026-10-13T18:00:00.000Z", endsAt: "2026-10-13T20:00:00.000Z", isOptional: 1 });
  world.addAttendance(optionalRaid, RAIDER, "present", 120);
  const cancelledRaid = world.addRaid({ startsAt: "2026-10-14T18:00:00.000Z", endsAt: "2026-10-14T20:00:00.000Z", status: "cancelled" });
  world.addAttendance(cancelledRaid, RAIDER, "present", 120);
  const inProgressRaid = world.addRaid({ startsAt: "2026-12-17T02:00:00.000Z", endsAt: "2026-12-17T04:00:00.000Z", status: "live" });
  world.addAttendance(inProgressRaid, RAIDER, "present", 60);
  const noShowRaid = world.addRaid({ startsAt: "2026-10-15T18:00:00.000Z", endsAt: "2026-10-15T20:00:00.000Z" });
  world.addAttendance(noShowRaid, RAIDER, "no_show", 120);
  const signupOnlyRaid = world.addRaid({ startsAt: "2026-10-16T18:00:00.000Z", endsAt: "2026-10-16T20:00:00.000Z" });
  world.database.prepare("INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (?, ?, 'going', ?)").run(signupOnlyRaid, RECRUIT, NOW);
  const heldRaid = world.addRaid({ startsAt: "2026-10-17T18:00:00.000Z", endsAt: "2026-10-17T20:00:00.000Z", heldUntil: "2026-12-20T00:00:00.000Z" });
  world.addAttendance(heldRaid, OFFICER, "present", 60);
  world.addAttendance(heldRaid, RECRUIT, "present", 60);
  const recruitFifth = world.addRaid({ startsAt: "2026-10-18T18:00:00.000Z", endsAt: "2026-10-18T20:00:00.000Z" });
  world.addBench(recruitFifth, RECRUIT, 0, 60);

  const rawRaider = await myLootTool(world.d1, RAIDER).run("{}");

  const expectedRaider = {
    season: "Season 1",
    qualified: true,
    creditedRaids: 6,
    qualifiesAfterRaids: 6,
    ledgers: [
      { ledger: "ordinary", credit: "+1/3", turn: 3, of: 5 },
      { ledger: "prized", credit: "-3/4", turn: 4, of: 5 },
      { ledger: "offspec", credit: "+2", turn: 3, of: 5 },
    ],
  };

  assert.equal(rawRaider, JSON.stringify(expectedRaider));
  assert.deepEqual(Schema.decodeUnknownSync(myLootReplySchema, strictFields)(JSON.parse(rawRaider)), expectedRaider);

  for (const args of ["not json", "[]", `{"member":"${OFFICER}"}`, "5", "", '{"__proto__":1}']) {
    assert.equal(await myLootTool(world.d1, RAIDER).run(args), rawRaider, args);
  }

  const discordRaider = await runDiscordMyLoot(world.d1, RAIDER);

  assert.equal(discordRaider.data.content, [
    "**Season 1**",
    "Qualified for prized priority (6 credited raids).",
    "",
    "• Ordinary main-spec ledger: credit +1/3 · turn 3 of 5",
    "• Prized main-spec ledger: credit -3/4 · turn 4 of 5",
    "• Offspec ledger: credit +2 · turn 3 of 5",
    "",
    "Higher credit wins a contested item; the earlier turn breaks an exact tie. https://tigerteam.gg/loot-system",
  ].join("\n"));

  const officerChat = Schema.decodeUnknownSync(myLootReplySchema, strictFields)(JSON.parse(await myLootTool(world.d1, OFFICER).run("{}")));

  assert.equal(officerChat.creditedRaids, 6);
  assert.equal(officerChat.qualified, true);

  const recruitChat = Schema.decodeUnknownSync(myLootReplySchema, strictFields)(JSON.parse(await myLootTool(world.d1, RECRUIT).run("{}")));

  assert.equal(recruitChat.creditedRaids, 5);
  assert.equal(recruitChat.qualified, false);
  assert.deepEqual(recruitChat.ledgers.find(entry => entry.ledger === "prized"), { ledger: "prized", credit: "0", turn: 3, of: 5 });
  assert.equal((await runDiscordMyLoot(world.d1, RECRUIT)).data.content, [
    "**Season 1**",
    "Recruit: 5 of 6 credited raids. Prized priority starts at the raid after your sixth.",
    "",
    "• Ordinary main-spec ledger: credit 0 · turn 4 of 5",
    "• Prized main-spec ledger: credit 0 · turn 3 of 5",
    "• Offspec ledger: credit 0 · turn 4 of 5",
    "",
    "Higher credit wins a contested item; the earlier turn breaks an exact tie. https://tigerteam.gg/loot-system",
  ].join("\n"));

  const newcomerChat = Schema.decodeUnknownSync(myLootReplySchema, strictFields)(JSON.parse(await myLootTool(world.d1, NEWCOMER).run("{}")));

  assert.deepEqual(newcomerChat.ledgers, [
    { ledger: "ordinary", credit: "0", turn: 5, of: 5 },
    { ledger: "prized", credit: "0", turn: 5, of: 5 },
    { ledger: "offspec", credit: "0", turn: 5, of: 5 },
  ]);

  for (const hidden of [DEMOTED, SOCIAL, FUTURE_TRIAL]) {
    const raw = await myLootTool(world.d1, hidden).run("{}");
    const parsed = Schema.decodeUnknownSync(myLootReplySchema, strictFields)(JSON.parse(raw));

    assert.deepEqual(parsed.ledgers, [], hidden);
    assert.equal(parsed.note, CHAT_EMPTY_NOTE, hidden);
    assert.equal((await runDiscordMyLoot(world.d1, hidden)).data.content, [
      "**Season 1**",
      "Recruit: 0 of 6 credited raids. Prized priority starts at the raid after your sixth.",
      "",
      DISCORD_EMPTY_NOTE,
      "",
      "Higher credit wins a contested item; the earlier turn breaks an exact tie. https://tigerteam.gg/loot-system",
    ].join("\n"), hidden);
  }
});

test("deferred /loot me sends no Discord update after lease loss and still reports ordinary read faults", async t => {
  const world = seedWorld();
  t.after(world.close);

  const updates: string[] = [];

  const submit = async (fault: Error) => {
    const { db } = wrapDb(world.d1, { onRecordBefore: () => { throw fault; } });
    const input = await routeMyLoot(db, RAIDER, NOW);
    const tasks: Promise<void>[] = [];

    const ctx: WithDbContext<CommandContext> = {
      ...commandContext(db),
      context: { waitUntil(task) { tasks.push(task); } },
      transport: withDiscordGlobalLimit(async (_, init) => {
        updates.push(String(init?.body));

        return Response.json({});
      }, createDiscordGlobalLimit()),
    };

    const ack = deferCommandReply(input, ctx, () => runPrepared(ctx.env, prepareLootCommand(input, ctx)));

    assert.deepEqual(await ack.json(), { type: 5, data: { flags: 64 } });
    assert.equal(tasks.length, 1);
    await Promise.all(tasks);
  };

  const lost = new LeaseLost("closed");

  await assert.rejects(submit(lost), error => error === lost);
  assert.deepEqual(updates, []);
  await submit(new Error("synthetic database fault"));
  assert.deepEqual(updates.map(body => JSON.parse(body)), [{ content: DISCORD_FAILED, allowed_mentions: { parse: [] } }]);
});

test("control: departure between active check and standing read discloses nothing on chat and Discord", async t => {
  for (const surface of ["chat", "discord"] as const) {
    const world = seedWorld();
    t.after(world.close);
    world.addSeason(1, "Season Secret", "open");
    world.setAccount(1, "ordinary", RAIDER, "1", "3", 1);

    const memberChecked = deferred();

    const wrapped = wrapDb(world.d1, {
      onMemberCheckAfter: () => {
        world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, RAIDER);
        memberChecked.resolve();
      },
      onRecordBefore: async () => {
        await memberChecked.promise;
      },
    });

    if (surface === "chat") {
      const raw = await myLootTool(wrapped.db, RAIDER).run("{}");

      assert.equal(raw, JSON.stringify({ error: NOT_ACTIVE }), surface);
    } else {
      const reply = await runDiscordMyLoot(wrapped.db, RAIDER);

      assert.equal(reply.data.content, DISCORD_NOT_ACTIVE, surface);
    }

    assert.equal(wrapped.memberChecks(), 1, surface);
    assert.equal(wrapped.recordReads(), 1, surface);
  }

  for (const surface of ["chat", "discord"] as const) {
    const world = seedWorld();
    t.after(world.close);
    world.addSeason(1, "Season Reverse", "open");
    world.setAccount(1, "ordinary", RAIDER, "1", "3", 1);

    const standingRead = deferred();

    const wrapped = wrapDb(world.d1, {
      onRecordAfter: () => {
        world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, RAIDER);
        standingRead.resolve();
      },
      onMemberCheckBefore: async () => {
        await standingRead.promise;
      },
    });

    if (surface === "chat") {
      assert.equal(await myLootTool(wrapped.db, RAIDER).run("{}"), JSON.stringify({ error: NOT_ACTIVE }), `${surface} reverse`);
    } else {
      assert.equal((await runDiscordMyLoot(wrapped.db, RAIDER)).data.content, DISCORD_NOT_ACTIVE, `${surface} reverse`);
    }
  }
});

test("control: departed and unknown callers get exact refusals, and faults stay distinct from no-season and denial", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addSeason(1, "Season 1", "open");
  world.setAccount(1, "ordinary", DEPARTED, "1", "2", 1);

  for (const caller of [DEPARTED, UNKNOWN]) {
    assert.equal(await myLootTool(world.d1, caller).run("{}"), JSON.stringify({ error: NOT_ACTIVE }), `chat ${caller}`);
    assert.equal((await runDiscordMyLoot(world.d1, caller)).data.content, DISCORD_NOT_ACTIVE, `discord ${caller}`);
  }

  const memberFault = new Error("D1_ERROR: secret_member_detail");
  const readFault = new Error("D1_ERROR: secret_standing_detail");

  await assert.rejects(myLootTool(wrapDb(world.d1, { onMemberCheckBefore: () => { throw memberFault; } }).db, RAIDER).run("{}"), error => error === memberFault);
  await assert.rejects(myLootTool(wrapDb(world.d1, { onRecordBefore: () => { throw readFault; } }).db, RAIDER).run("{}"), error => error === readFault);
  assert.equal((await runDiscordMyLoot(wrapDb(world.d1, { onMemberCheckBefore: () => { throw memberFault; } }).db, RAIDER)).data.content, DISCORD_FAILED);
  assert.equal((await runDiscordMyLoot(wrapDb(world.d1, { onRecordBefore: () => { throw readFault; } }).db, RAIDER)).data.content, DISCORD_FAILED);

  const leaseCheck = new LeaseLost("closed on check");
  const leaseRead = new LeaseLost("closed on read");

  await assert.rejects(myLootTool(wrapDb(world.d1, { onMemberCheckBefore: () => { throw leaseCheck; } }).db, RAIDER).run("{}"), error => error === leaseCheck);
  await assert.rejects(myLootTool(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, RAIDER).run("{}"), error => error === leaseRead);
  await assert.rejects(myLootTool(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, DEPARTED).run("{}"), error => error === leaseRead);
  await assert.rejects(runDiscordMyLoot(wrapDb(world.d1, { onMemberCheckBefore: () => { throw leaseCheck; } }).db, RAIDER), error => error === leaseCheck);
  await assert.rejects(runDiscordMyLoot(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, RAIDER), error => error === leaseRead);
  await assert.rejects(runDiscordMyLoot(wrapDb(world.d1, { onRecordBefore: () => { throw leaseRead; } }).db, DEPARTED), error => error === leaseRead);

  const stack = quietStack(12);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const gm = fixtureId("member.m01");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "my loot");
  await stack.hook(runId, channel, member, "my loot", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1000) + RUN_TOKEN_SECONDS });

  const callApi = async (callId: string, db: D1Database = stack.env.DB, family: "read" | "write" = "read") => {
    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/my_loot`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  assert.equal((await callApi("write-1", stack.env.DB, "write")).status, 403);

  const failedCheck = await callApi("fail-check", wrapDb(stack.env.DB, { onMemberCheckBefore: () => { throw memberFault; } }).db);

  assert.equal(failedCheck.status, 200);
  assert.equal(failedCheck.body.isError, true);
  assert.equal(failedCheck.body.text.includes("secret_member_detail"), false);

  const failedRead = await callApi("fail-read", wrapDb(stack.env.DB, { onRecordBefore: () => { throw readFault; } }).db);

  assert.equal(failedRead.status, 200);
  assert.equal(failedRead.body.isError, true);
  assert.equal(failedRead.body.text.includes("secret_standing_detail"), false);

  const leaseCheckApi = await callApi("lease-check", wrapDb(stack.env.DB, { onMemberCheckBefore: () => { throw leaseCheck; } }).db);
  const leaseReadApi = await callApi("lease-read", wrapDb(stack.env.DB, { onRecordBefore: () => { throw leaseRead; } }).db);

  assert.equal(leaseCheckApi.status, 409);
  assert.equal(leaseCheckApi.body.isError, true);
  assert.equal(leaseReadApi.status, 409);
  assert.equal(leaseReadApi.body.isError, true);

  const checkParity = async (label: string, expectedDiscord: (chat: MyLootOutput | null) => string) => {
    const directOutcome = await runTestEffect(stack.env.DB, Effect.result(runEffect(myLoot, {}, myLootServices(member, NOW))));
    const directValue = Result.isSuccess(directOutcome) ? directOutcome.success : directOutcome.failure;
    const chat = await myLootTool(stack.env.DB, member, NOW).run("{}");
    const api = await callApi(`parity-${label}`);
    const discord = await runDiscordMyLoot(stack.env.DB, member, NOW);

    assert.equal(api.status, 200, label);
    assert.equal(api.body.isError, false, label);
    assert.equal(chat, JSON.stringify(directValue), `${label} chat`);
    assert.equal(api.body.text, JSON.stringify(directValue), `${label} api`);
    assert.equal(discord.data.content, expectedDiscord(Result.isSuccess(directOutcome) ? directOutcome.success : null), `${label} discord`);
  };

  await checkParity("no-season", () => DISCORD_NO_SEASON);

  stack.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, 'Season API', 'open', 'seed', ?, ?, '{}')").run(gm, NOW);
  stack.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(member);
  await checkParity("empty-ledgers", () => [
    "**Season API**",
    "Recruit: 0 of 6 credited raids. Prized priority starts at the raid after your sixth.",
    "",
    DISCORD_EMPTY_NOTE,
    "",
    "Higher credit wins a contested item; the earlier turn breaks an exact tie. https://tigerteam.gg/loot-system",
  ].join("\n"));

  stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(member);
  stack.database.prepare("INSERT INTO qm_accounts (season_id, ledger, member_id, credit_num, credit_den, turn) VALUES (1, 'ordinary', ?, '-4', '6', 1)").run(member);
  await checkParity("loaded", chat => {
    assert.ok(chat !== null && chat.season === "Season API");
    const ordinary = chat.ledgers.find(entry => entry.ledger === "ordinary");
    const prized = chat.ledgers.find(entry => entry.ledger === "prized");
    const offspec = chat.ledgers.find(entry => entry.ledger === "offspec");
    assert.ok(ordinary !== undefined && prized !== undefined && offspec !== undefined);

    return [
      "**Season API**",
      "Recruit: 0 of 6 credited raids. Prized priority starts at the raid after your sixth.",
      "",
      `• Ordinary main-spec ledger: credit -2/3 · turn ${ordinary.turn} of ${ordinary.of}`,
      `• Prized main-spec ledger: credit 0 · turn ${prized.turn} of ${prized.of}`,
      `• Offspec ledger: credit 0 · turn ${offspec.turn} of ${offspec.of}`,
      "",
      "Higher credit wins a contested item; the earlier turn breaks an exact tie. https://tigerteam.gg/loot-system",
    ].join("\n");
  });

  const invalidWrapped = wrapDb(stack.env.DB);

  for (const input of [{ extra: 1 }, { member }, []]) {
    const invalid = await runTestEffect(invalidWrapped.db, Effect.result(runEffect(myLoot, input, myLootServices(member, NOW))));

    assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput);
  }

  assert.equal(invalidWrapped.totalReads(), 0);

  const deniedAtRead = await run(myLoot, {}, Context.make(LootCaller, {
    memberId: member,
    isActiveMember: Effect.succeed(true),
  }).pipe(
    Context.add(LootStanding, { read: () => Effect.succeed({ status: "denied" }) }),
    Context.add(RequestTime, { now: NOW }),
  ));

  assert.ok(Result.isFailure(deniedAtRead));
  assert.deepEqual(deniedAtRead.failure, { error: NOT_ACTIVE });

  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, member);
  await checkParity("denied", () => DISCORD_NOT_ACTIVE);
});

const SENTINEL_ROW = {
  authorized: 1,
  kind: null,
  season_id: null,
  season_name: null,
  season_seed: null,
  season_started_at: null,
  season_ledger_revision: null,
  member_id: null,
  joined_at: null,
  ledger: null,
  credit_num: null,
  credit_den: null,
  turn: null,
  raid_id: null,
  raid_start: null,
  raid_end: null,
  minutes: null,
  spans: null,
  from_minute: null,
  to_minute: null,
} as const;

const SEASON_ROW = {
  ...SENTINEL_ROW,
  kind: "season",
  season_id: 1,
  season_name: "Season 1",
  season_seed: "seed",
  season_started_at: NOW,
  season_ledger_revision: 0,
} as const;

const ROSTER_ROW = {
  ...SENTINEL_ROW,
  kind: "roster",
  member_id: RAIDER,
  joined_at: JOINED,
} as const;

const ACCOUNT_ROW = {
  ...SENTINEL_ROW,
  kind: "account",
  member_id: RAIDER,
  ledger: "ordinary",
  credit_num: "1",
  credit_den: "3",
  turn: 1,
} as const;

const ATTENDANCE_ROW = {
  ...SENTINEL_ROW,
  kind: "attendance",
  member_id: RAIDER,
  raid_id: 10,
  raid_start: 1000,
  raid_end: 8200,
  minutes: 60,
  spans: null,
} as const;

const BENCH_ROW = {
  ...SENTINEL_ROW,
  kind: "bench",
  member_id: RAIDER,
  raid_id: 11,
  raid_start: 1000,
  raid_end: 8200,
  from_minute: 0,
  to_minute: 60,
} as const;

test("readMemberStanding runs one guarded query, preserves empty season metadata, normalizes credits, and rejects invalid inputs and rows", async t => {
  const world = seedWorld();
  t.after(world.close);

  assert.equal("standing" in quartermasterDomain, false);

  const noSeasonWrapped = wrapDb(world.d1);
  assert.deepEqual(await runTestEffect(noSeasonWrapped.db, readMemberStanding({ member_id: RAIDER }, NOW)), { status: "ok", standing: null });
  assert.equal(noSeasonWrapped.totalReads(), 1);

  world.database.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at, opening_order) VALUES (1, '', 'open', '', ?, '', '{}')").run(GM);
  world.setAccount(1, "ordinary", RAIDER, "1", "-2", 1);
  world.setAccount(1, "prized", RAIDER, "0", "5", 1);

  const openWrapped = wrapDb(world.d1);
  const open = await runTestEffect(openWrapped.db, readMemberStanding({ member_id: RAIDER }, NOW));
  assert.equal(openWrapped.totalReads(), 1);
  assert.equal(open.status, "ok");
  assert.ok(open.standing !== null);
  assert.deepEqual(open.standing.season, { id: 1, name: "", seed: "", started_at: "", ledger_revision: 2 });
  assert.deepEqual(open.standing.ledgers.find(entry => entry.ledger === "ordinary")?.credit, { num: -1n, den: 2n });
  assert.deepEqual(open.standing.ledgers.find(entry => entry.ledger === "prized")?.credit, { num: 0n, den: 1n });

  for (const caller of [DEPARTED, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);
    assert.deepEqual(await runTestEffect(wrapped.db, readMemberStanding({ member_id: caller }, NOW)), { status: "denied" }, caller);
    assert.equal(wrapped.totalReads(), 1, caller);
  }

  for (const memberId of ["", "   "]) {
    const wrapped = wrapDb(world.d1);
    await assert.rejects(runTestEffect(wrapped.db, readMemberStanding({ member_id: memberId }, NOW)), /actor must be identified/u);
    assert.equal(wrapped.totalReads(), 0);
  }

  for (const now of ["", "not-a-date"]) {
    const wrapped = wrapDb(world.d1);
    await assert.rejects(runTestEffect(wrapped.db, readMemberStanding({ member_id: RAIDER }, now)), /now must be an ISO timestamp/u);
    assert.equal(wrapped.totalReads(), 0);
  }

  const malformedCases: readonly (readonly Readonly<Record<string, string | number | boolean | null>>[])[] = [
    [{ ...SENTINEL_ROW, authorized: 0 }],
    [{ ...SENTINEL_ROW, extra: true }],
    [SENTINEL_ROW, SEASON_ROW],
    [SEASON_ROW, SENTINEL_ROW],
    [{ ...SENTINEL_ROW, season_id: 1 }],
    [ROSTER_ROW],
    [SEASON_ROW, SEASON_ROW],
    [{ ...SEASON_ROW, season_name: null }],
    [{ ...SEASON_ROW, member_id: RAIDER }],
    [SEASON_ROW, { ...ROSTER_ROW, joined_at: null }],
    [SEASON_ROW, { ...ROSTER_ROW, turn: 1 }],
    [SEASON_ROW, ROSTER_ROW, ROSTER_ROW],
    [SEASON_ROW, { ...ACCOUNT_ROW, ledger: "invalid" }],
    [SEASON_ROW, { ...ACCOUNT_ROW, credit_num: "" }],
    [SEASON_ROW, { ...ACCOUNT_ROW, credit_den: "abc" }],
    [SEASON_ROW, { ...ACCOUNT_ROW, credit_den: "0" }],
    [SEASON_ROW, { ...ACCOUNT_ROW, raid_id: 1 }],
    [SEASON_ROW, ACCOUNT_ROW, ACCOUNT_ROW],
    [SEASON_ROW, { ...ATTENDANCE_ROW, member_id: OFFICER }],
    [SEASON_ROW, { ...ATTENDANCE_ROW, raid_start: null }],
    [SEASON_ROW, { ...ATTENDANCE_ROW, from_minute: 0 }],
    [SEASON_ROW, ATTENDANCE_ROW, ATTENDANCE_ROW],
    [SEASON_ROW, { ...BENCH_ROW, member_id: OFFICER }],
    [SEASON_ROW, { ...BENCH_ROW, from_minute: -1 }],
    [SEASON_ROW, { ...BENCH_ROW, from_minute: 30, to_minute: 30 }],
    [SEASON_ROW, { ...BENCH_ROW, minutes: 60 }],
    [SEASON_ROW, BENCH_ROW, BENCH_ROW],
  ];

  for (const rows of malformedCases) {
    await assert.rejects(runTestEffect(fakeDbReturning(rows), readMemberStanding({ member_id: RAIDER }, NOW)), /unverified|incomplete|multiple|duplicate|unrelated|without an open season|denominator/u);
  }
});

test("guarded standing query uses indexes and catalog definitions match the contract", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addSeason(1, "Season 1", "open");

  const wrapped = wrapDb(world.d1, {
    onRecordBefore: (_count, query) => {
      const plan = world.database.prepare(`EXPLAIN QUERY PLAN ${query}`).all(RAIDER, RAIDER, NOW, NOW, RAIDER, RAIDER);
      const text = plan.map(row => String(row["detail"])).join("\n");

      assert.match(text, /SEARCH members USING (?:INTEGER |INDEX sqlite_autoindex_members_1|PRIMARY KEY)/u);
      assert.match(text, /idx_qm_seasons_open/u);
      assert.doesNotMatch(text, /SCAN a\b/u);
      assert.doesNotMatch(text, /SCAN b\b/u);
    },
  });

  const result = await runTestEffect(wrapped.db, readMemberStanding({ member_id: RAIDER }, NOW));
  assert.equal(result.status, "ok");
  assert.equal(wrapped.recordReads(), 1);

  const stack = quietStack(12);
  t.after(() => stack.close());
  const row = { message_id: "700000000000000220", channel_id: "700000000000000221", requester_id: fixtureId("member.m02"), request_text: "x", created_at: stack.now, reference_id: null };

  await checkMemberCatalog(stack, row, withSkillPointer(toolDefinition(myLootContract)));
});
