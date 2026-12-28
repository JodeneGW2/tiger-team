import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { readGuildTimeOff } from "../src/domain/members.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { MAX_GUILD_TIME_OFF_NOTICES } from "../src/stores/membership-store.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { guildTimeOffTool, runGuildTimeOff } from "../src/agent-time-off.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE, GUILD_TIME_OFF_BASIS, GUILD_TIME_OFF_UNAVAILABLE_MESSAGE, type GuildNotice } from "../src/capabilities/away-data.ts";
import {
  GUILD_TIME_OFF_DENIED_MESSAGE,
  GUILD_TIME_OFF_INVALID_MESSAGE,
  GUILD_TIME_OFF_REVERSED_DATES_MESSAGE,
  GuildTimeOffAccess,
  GuildTimeOffDenied,
  GuildTimeOffEvidenceUnavailable,
  guildTimeOff,
  guildTimeOffContract,
  type AuthorizedGuildTimeOff,
} from "../src/capabilities/away.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, runPrepared, invokeCapability as invoke, runCapability as run } from "./run-effect.ts";
import { boundTool } from "./bound-tools.ts";

const NOW_CST = "2026-12-17T03:00:00.000Z";

const NOW_CDT = "2026-07-02T04:30:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const GM = "410000000000000001";

const OFFICER = "410000000000000002";

const RAID_LEAD = "410000000000000003";

const RAIDER = "410000000000000004";

const STALE_LEAD = "410000000000000005";

const FORMER_OFFICER = "410000000000000006";

const FORMER_GM = "410000000000000007";

const FORMER_LEAD = "410000000000000008";

const TRIAL = "410000000000000009";

const RESERVE = "410000000000000010";

const MEMBER = "410000000000000011";

const FOUNDING = "410000000000000012";

const NO_MAIN = "410000000000000013";

const ARCHIVED_MAIN = "410000000000000014";

const ALT_ONLY = "410000000000000015";

const UNKNOWN = "410000000000000099";

const decodeToolApi = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
}), strictFields);

const decodeWireReply = Schema.decodeUnknownSync(Schema.Struct({
  basis: Schema.String,
  today: Schema.String,
  range: Schema.Struct({ from: Schema.String, to: Schema.NullOr(Schema.String) }),
  count: Schema.Int,
  truncated: Schema.Boolean,
  notices: Schema.Array(Schema.Struct({
    member: Schema.String,
    mention: Schema.String,
    from: Schema.String,
    to: Schema.String,
    reason: Schema.String,
  })),
}), strictFields);

const decodeEmptyBody = Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite, notices: Schema.Array(Schema.Unknown) }));

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onMemberCheck?: (query: string, count: number) => Promise<void> | void;
  readonly onAbsenceRead?: (query: string, count: number) => Promise<void> | void;
  readonly onAnyRead?: (query: string) => void;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}) {
  let memberChecks = 0;
  let absenceReads = 0;
  let totalPrepares = 0;

  const isMemberOnly = (query: string) => /\bFROM\s+members\b/iu.test(query) && !/\bFROM\s+absences\b/iu.test(query);

  const wrapStatement = (query: string, statement: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values: D1Value[]) => wrapStatement(query, statement.bind(...values)),
    run: (): Promise<D1Result> => statement.run(),
    first: async <T extends object>() => {
      hooks.onAnyRead?.(query);

      if (isMemberOnly(query)) {
        memberChecks += 1;
        await hooks.onMemberCheck?.(query, memberChecks);
      }

      return statement.first<T>();
    },
    all: async <T extends object>() => {
      hooks.onAnyRead?.(query);

      if (/\bFROM\s+absences\b/iu.test(query)) {
        absenceReads += 1;
        await hooks.onAbsenceRead?.(query, absenceReads);
      }

      return statement.all<T>();
    },
  });

  const db: D1Database = {
    prepare: query => {
      totalPrepares += 1;
      hooks.onPrepare?.(query);

      return wrapStatement(query, base.prepare(query));
    },
  };

  return {
    db,
    memberChecks: () => memberChecks,
    absenceReads: () => absenceReads,
    totalPrepares: () => totalPrepares,
  };
}

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();

  const addMember = database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?)",
  );

  addMember.run(GM, "Guild Master", "gm", "[]", JOINED, null);
  addMember.run(OFFICER, "Duty Officer", "officer", "[]", JOINED, null);
  addMember.run(RAID_LEAD, "Lead Officer", "officer", '["raid_lead"]', JOINED, null);
  addMember.run(RAIDER, "Raider Alias", "raider", "[]", JOINED, null);
  addMember.run(STALE_LEAD, "Stale Lead", "raider", '["raid_lead"]', JOINED, null);
  addMember.run(FORMER_OFFICER, "Former Officer", "officer", "[]", JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(FORMER_GM, "Former GM", "gm", "[]", JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(FORMER_LEAD, "Former Lead", "officer", '["raid_lead"]', JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(TRIAL, "Trial Member", "trial", "[]", JOINED, null);
  addMember.run(RESERVE, "Reserve Member", "reserve", "[]", JOINED, null);
  addMember.run(MEMBER, "Plain Member", "member", "[]", JOINED, null);
  addMember.run(FOUNDING, "Founding Member", "founding", "[]", JOINED, null);
  addMember.run(NO_MAIN, "  NoMain Alias  ", "raider", "[]", JOINED, null);
  addMember.run(ARCHIVED_MAIN, "Archived Alias", "raider", "[]", JOINED, null);
  addMember.run(ALT_ONLY, "Alt Alias", "raider", "[]", JOINED, null);

  const addCharacter = database.prepare(
    "INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, ?, ?, 'mage', 'frost', 'ranged', ?, ?)",
  );

  addCharacter.run(RAIDER, "Birch", "Hollow", 1, null);
  addCharacter.run(ARCHIVED_MAIN, "Old", "Main", 1, "2026-08-01T00:00:00.000Z");
  addCharacter.run(ALT_ONLY, "Side", "Alt", 0, null);

  const addAbsence = (memberId: string, fromDate: string, toDate: string, reasonClass: string | null = "travel") => {
    database.prepare(
      "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(memberId, fromDate, toDate, reasonClass, JOINED);
  };

  return { database, d1, addAbsence, close: () => database.close() };
}

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

function makeNotice(index: number): GuildNotice {
  const suffix = String(index).padStart(3, "0");

  return {
    member: `Member ${suffix}`,
    mention: `<@420000000000000${suffix}>`,
    from: "2026-12-20",
    to: "2026-12-21",
    reason: "work",
  };
}

function fakeDbReturning(results: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    first: async () => null,
    all: async <T extends object>() => ({
      // SAFETY: test fixture supplies explicit malformed rows to verify owner validation.
      results: [...results] as T[],
    }),
  };

  return { prepare: () => statement };
}

test("readGuildTimeOff allows GM, officers, and officer raid leads, and denies everyone else", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  world.addAbsence(RAIDER, "2026-12-16", "2026-12-18", "travel");

  for (const allowed of [GM, OFFICER, RAID_LEAD]) {
    const result = await runTestEffect(world.d1, readGuildTimeOff({ member_id: allowed }, { fromDate: "2026-12-16", toDate: "2026-12-31" }));

    assert.equal(result.status, "ok", allowed);
    assert.equal(result.notices.length, 1, allowed);
    assert.equal(result.truncated, false, allowed);
  }

  for (const denied of [RAIDER, STALE_LEAD, FORMER_OFFICER, FORMER_GM, FORMER_LEAD, TRIAL, RESERVE, MEMBER, FOUNDING, UNKNOWN]) {
    const result = await runTestEffect(world.d1, readGuildTimeOff({ member_id: denied }, { fromDate: "2026-12-16", toDate: "2026-12-31" }));

    assert.deepEqual(result, { status: "denied" }, denied);
  }
});

test("readGuildTimeOff distinguishes empty from denied, filters rows, enforces bounds, and rejects malformed rows", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  assert.deepEqual(
    await runTestEffect(world.d1, readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-12-16", toDate: "2026-12-31" })),
    { status: "ok", notices: [], truncated: false },
  );
  assert.deepEqual(
    await runTestEffect(world.d1, readGuildTimeOff({ member_id: RAIDER }, { fromDate: "2026-12-16", toDate: "2026-12-31" })),
    { status: "denied" },
  );

  world.addAbsence(RAIDER, "2026-12-01", "2026-12-15", "work");
  world.addAbsence(RAIDER, "2026-12-16", "2026-12-16", "travel");
  world.addAbsence(NO_MAIN, "2026-12-15", "2026-12-16", null);
  world.addAbsence(ARCHIVED_MAIN, "2026-12-16", "2026-12-20", "family");
  world.addAbsence(ALT_ONLY, "2026-12-17", "2026-12-18", "other");
  world.addAbsence(FORMER_OFFICER, "2026-12-16", "2026-12-18", "work");

  const loaded = await runTestEffect(world.d1, readGuildTimeOff({ member_id: RAID_LEAD }, { fromDate: "2026-12-16", toDate: "2026-12-16" }));

  assert.equal(loaded.status, "ok");
  assert.equal(loaded.truncated, false);
  assert.deepEqual(loaded.notices, [
    { memberId: NO_MAIN, displayName: "  NoMain Alias  ", character: null, fromDate: "2026-12-15", toDate: "2026-12-16", reasonClass: null },
    { memberId: ARCHIVED_MAIN, displayName: "Archived Alias", character: null, fromDate: "2026-12-16", toDate: "2026-12-20", reasonClass: "family" },
    { memberId: RAIDER, displayName: "Raider Alias", character: "Birch Hollow", fromDate: "2026-12-16", toDate: "2026-12-16", reasonClass: "travel" },
  ]);

  await assert.rejects(runTestEffect(world.d1, readGuildTimeOff({ member_id: "   " }, { fromDate: "2026-12-16", toDate: "2026-12-16" })), /actor must be identified/u);
  await assert.rejects(runTestEffect(world.d1, readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-02-30", toDate: "2026-12-16" })), /YYYY-MM-DD/u);
  await assert.rejects(runTestEffect(world.d1, readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-12-16", toDate: "bad" })), /YYYY-MM-DD/u);
  await assert.rejects(runTestEffect(world.d1, readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-12-18", toDate: "2026-12-16" })), /before fromDate/u);

  for (const limit of [0, -1, 1.5, MAX_GUILD_TIME_OFF_NOTICES + 1]) {
    await assert.rejects(runTestEffect(world.d1, readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-12-16", toDate: "2026-12-16", limit })), /limit/u);
  }

  for (const malformed of [
    [{ authorized: 0, notice_id: null, member_id: null, display_name: null, character: null, from_date: null, to_date: null, reason_class: null }],
    [
      { authorized: 1, notice_id: null, member_id: null, display_name: null, character: null, from_date: null, to_date: null, reason_class: null },
      { authorized: 1, notice_id: 1, member_id: RAIDER, display_name: "Raider", character: null, from_date: "2026-12-16", to_date: "2026-12-16", reason_class: null },
    ],
    [{ authorized: 1, notice_id: 1, member_id: null, display_name: "Raider", character: null, from_date: "2026-12-16", to_date: "2026-12-16", reason_class: null }],
  ]) {
    await assert.rejects(runTestEffect(fakeDbReturning(malformed), readGuildTimeOff({ member_id: OFFICER }, { fromDate: "2026-12-16", toDate: "2026-12-16" })), /unverified|incomplete/u);
  }
});

test("guildTimeOff Effect capability separates loaded, empty, refused, unavailable_evidence, and invalid input", async () => {
  assert.deepEqual(guildTimeOffContract.annotations, {
    readOnly: true,
    destructive: false,
    idempotent: true,
    openWorld: false,
  });

  let listCalls = 0;

  const servicesOf = (authorize: () => Effect.Effect<AuthorizedGuildTimeOff, GuildTimeOffDenied | GuildTimeOffEvidenceUnavailable>, now = NOW_CST) =>
    Context.make(GuildTimeOffAccess, { authorize }).pipe(Context.add(RequestTime, { now }));

  const empty = await invoke(guildTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: OFFICER,
    list: request => {
      listCalls += 1;
      assert.deepEqual(request, { from: "2026-12-16", to: "9999-12-31", limit: MAX_GUILD_TIME_OFF_NOTICES });

      return Effect.succeed({ status: "ok", notices: [], truncated: false });
    },
  })));

  assert.deepEqual(empty, {
    outcome: "empty",
    basis: GUILD_TIME_OFF_BASIS,
    today: "2026-12-16",
    range: { from: "2026-12-16", to: null },
    count: 0,
    truncated: false,
    notices: [],
  });
  assert.equal(listCalls, 1);

  const loaded = await invoke(guildTimeOff, { to: "2026-12-31" }, servicesOf(() => Effect.succeed({
    memberId: OFFICER,
    list: () => Effect.succeed({ status: "ok", notices: Array.from({ length: 105 }, (_, index) => makeNotice(index + 1)), truncated: false }),
  })));

  assert.equal(loaded.outcome, "loaded");
  assert.equal(loaded.count, 100);
  assert.equal(loaded.truncated, true);
  assert.equal(loaded.notices.length, 100);
  assert.deepEqual(loaded.range, { from: "2026-12-16", to: "2026-12-31" });

  const inconsistent = await invoke(guildTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: OFFICER,
    list: () => Effect.succeed({ status: "ok", notices: [], truncated: true }),
  })));

  assert.deepEqual(inconsistent, {
    outcome: "unavailable_evidence",
    reason: "read",
    message: GUILD_TIME_OFF_UNAVAILABLE_MESSAGE,
  });

  const deniedAtRead = await invoke(guildTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: OFFICER,
    list: () => Effect.succeed({ status: "denied" }),
  })));

  assert.deepEqual(deniedAtRead, {
    outcome: "refused",
    reason: "not_officer",
    status: 403,
    message: GUILD_TIME_OFF_DENIED_MESSAGE,
  });

  const deniedBeforeDates = await invoke(guildTimeOff, { from: "2026-12-20", to: "2026-12-10" }, servicesOf(() => Effect.fail(new GuildTimeOffDenied({
    status: 403,
    reason: "not_officer",
    message: GUILD_TIME_OFF_DENIED_MESSAGE,
  }))));

  assert.equal(deniedBeforeDates.outcome, "refused");
  assert.equal(deniedBeforeDates.reason, "not_officer");

  const reversed = await invoke(guildTimeOff, { to: "2026-12-15" }, servicesOf(() => Effect.succeed({
    memberId: OFFICER,
    list: () => assert.fail("reversed dates must not call list"),
  })));

  assert.deepEqual(reversed, {
    outcome: "refused",
    reason: "reversed_dates",
    status: 400,
    message: GUILD_TIME_OFF_REVERSED_DATES_MESSAGE,
  });

  const accessDown = await invoke(guildTimeOff, {}, servicesOf(() => Effect.fail(new GuildTimeOffEvidenceUnavailable({
    reason: "access",
    message: GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE,
  }))));

  assert.deepEqual(accessDown, {
    outcome: "unavailable_evidence",
    reason: "access",
    message: GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE,
  });

  for (const bad of [{ from: "2026-02-30" }, { memberId: OFFICER }, null, ["2026-12-16"]]) {
    const result = await run(guildTimeOff, bad, servicesOf(() => assert.fail("invalid input must not authorize")));

    assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput);
    assert.equal(result.failure.message, GUILD_TIME_OFF_INVALID_MESSAGE);
  }

  await assert.rejects(
    invoke(guildTimeOff, {}, servicesOf(() => Effect.succeed({ memberId: "  ", list: () => assert.fail("empty memberId must not list") }))),
    /empty memberId/u,
  );
});

test("guild_time_off preserves chat wire projection, guild date semantics (CST/CDT), names, reasons, and output cap", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  world.addAbsence(NO_MAIN, "2026-12-15", "2026-12-16", null);
  world.addAbsence(ARCHIVED_MAIN, "2026-12-16", "2026-12-16", "family");
  world.addAbsence(ALT_ONLY, "2026-12-16", "2026-12-16", "work");
  world.addAbsence(RAIDER, "2026-12-16", "2026-12-18", "travel");

  const tool = boundTool(world.d1, guildTimeOffTool(RAID_LEAD, NOW_CST));

  assert.deepEqual(tool.definition, toolDefinition(guildTimeOffContract));

  const handler = t.mock.method(guildTimeOff, "handler");
  const raw = await tool.run("{}");
  const parsed = decodeWireReply(JSON.parse(raw));

  assert.equal(handler.mock.callCount(), 1, "guildTimeOffTool must run guildTimeOff.handler once");

  assert.deepEqual(Object.keys(parsed), ["basis", "today", "range", "count", "truncated", "notices"]);
  assert.equal("outcome" in parsed, false);
  assert.deepEqual(parsed, {
    basis: GUILD_TIME_OFF_BASIS,
    today: "2026-12-16",
    range: { from: "2026-12-16", to: null },
    count: 4,
    truncated: false,
    notices: [
      { member: "no character linked (NoMain Alias)", mention: `<@${NO_MAIN}>`, from: "2026-12-15", to: "2026-12-16", reason: "other" },
      { member: "no character linked (Alt Alias)", mention: `<@${ALT_ONLY}>`, from: "2026-12-16", to: "2026-12-16", reason: "work" },
      { member: "no character linked (Archived Alias)", mention: `<@${ARCHIVED_MAIN}>`, from: "2026-12-16", to: "2026-12-16", reason: "family" },
      { member: "Birch Hollow", mention: `<@${RAIDER}>`, from: "2026-12-16", to: "2026-12-18", reason: "travel" },
    ],
  });

  const cdt = await runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CDT }));

  assert.equal(handler.mock.callCount(), 2, "runGuildTimeOff must run guildTimeOff.handler once");
  assert.equal(cdt.kind, "loaded");
  assert.equal(cdt.decision.today, "2026-07-01");
  assert.deepEqual(cdt.decision.range, { from: "2026-07-01", to: null });

  const cdtEmpty = await runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CDT }, { to: "2026-07-01" }));

  assert.equal(handler.mock.callCount(), 3, "filtered runGuildTimeOff must run guildTimeOff.handler once");
  assert.equal(cdtEmpty.kind, "empty");
  assert.deepEqual(cdtEmpty.decision.range, { from: "2026-07-01", to: "2026-07-01" });

  const capWorld = seedWorld();

  t.after(() => capWorld.close());

  for (let i = 0; i < MAX_GUILD_TIME_OFF_NOTICES; i += 1) {
    capWorld.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work");
  }

  const exact = decodeWireReply(JSON.parse(await boundTool(capWorld.d1, guildTimeOffTool(GM, NOW_CST)).run("{}")));

  assert.equal(exact.count, 100);
  assert.equal(exact.truncated, false);
  assert.equal(exact.notices.length, 100);

  capWorld.addAbsence(RAIDER, "2026-12-22", "2026-12-22", "travel");

  const capped = decodeWireReply(JSON.parse(await boundTool(capWorld.d1, guildTimeOffTool(GM, NOW_CST)).run("{}")));

  assert.equal(capped.count, 100);
  assert.equal(capped.truncated, true);
  assert.equal(capped.notices.length, 100);
  assert.equal(capped.notices.some(notice => notice.from === "2026-12-22"), false);
});

test("demotion or departure between authorization and read discloses nothing", async t => {
  const mutations = [
    { label: "demotion to raider", actor: RAID_LEAD, sql: "UPDATE members SET rank = 'raider' WHERE id = ?" },
    { label: "demotion keeping stale raid_lead duty", actor: RAID_LEAD, sql: "UPDATE members SET rank = 'raider', duties = '[\"raid_lead\"]' WHERE id = ?" },
    { label: "demotion to member", actor: OFFICER, sql: "UPDATE members SET rank = 'member' WHERE id = ?" },
    { label: "gm demotion to raider", actor: GM, sql: "UPDATE members SET rank = 'raider' WHERE id = ?" },
    { label: "departure", actor: RAID_LEAD, sql: "UPDATE members SET left_at = '2026-12-17T03:00:01.000Z' WHERE id = ?" },
  ] as const;

  for (const seedNotice of [true, false]) {
    for (const mutation of mutations) {
      const world = seedWorld();

      t.after(() => world.close());

      if (seedNotice) {
        world.addAbsence(RAIDER, "2026-12-16", "2026-12-18", "travel");
      }

      const wrapped = wrapDb(world.d1, {
        onAbsenceRead: () => {
          world.database.prepare(mutation.sql).run(mutation.actor);
        },
      });

      const outcome = await runTestEffect({ DB: wrapped.db }, runGuildTimeOff({ memberId: mutation.actor, now: NOW_CST }));

      assert.equal(outcome.kind, "refused", `${mutation.label} (seeded=${seedNotice})`);
      assert.deepEqual(outcome.decision, {
        outcome: "refused",
        reason: "not_officer",
        status: 403,
        message: GUILD_TIME_OFF_DENIED_MESSAGE,
      });
      assert.equal(wrapped.memberChecks(), 1);
      assert.equal(wrapped.absenceReads(), 1);
    }
  }

  const wireWorld = seedWorld();

  t.after(() => wireWorld.close());
  wireWorld.addAbsence(RAIDER, "2026-12-16", "2026-12-18", "travel");

  const paused = deferred();
  const resume = deferred();

  const wrapped = wrapDb(wireWorld.d1, {
    onAbsenceRead: async () => {
      paused.resolve();
      await resume.promise;
    },
  });

  const pendingDemoted = boundTool(wrapped.db, guildTimeOffTool(RAID_LEAD, NOW_CST)).run("{}");

  await paused.promise;
  wireWorld.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(RAID_LEAD);
  const activeOfficerReply = await runTestEffect({ DB: wireWorld.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }));

  resume.resolve();
  const raw = await pendingDemoted;

  assert.equal(raw, JSON.stringify({ error: GUILD_TIME_OFF_DENIED_MESSAGE }));
  assert.equal(raw.includes("Birch"), false);
  assert.equal(raw.includes(RAIDER), false);
  assert.equal(activeOfficerReply.kind, "loaded");
  assert.equal(activeOfficerReply.decision.count, 1);
});

test("adapter distinguishes missing evidence from denied and empty, skips reads on refusal, and propagates LeaseLost", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  world.addAbsence(RAIDER, "2026-12-16", "2026-12-18", "travel");

  const handler = t.mock.method(guildTimeOff, "handler");
  const invalidWrapped = wrapDb(world.d1);

  for (const bad of ["{", "null", '{"from":"2026-02-30"}', `{"memberId":"${RAIDER}"}`]) {
    assert.equal(await boundTool(invalidWrapped.db, guildTimeOffTool(OFFICER, NOW_CST)).run(bad), JSON.stringify({ error: GUILD_TIME_OFF_INVALID_MESSAGE }));
  }

  assert.equal(invalidWrapped.totalPrepares(), 0);
  assert.equal(handler.mock.callCount(), 0, "invalid guild_time_off input must not run guildTimeOff.handler");

  const deniedWrapped = wrapDb(world.d1);
  const deniedOutcome = await runTestEffect({ DB: deniedWrapped.db }, runGuildTimeOff({ memberId: STALE_LEAD, now: NOW_CST }, { from: "2026-12-20", to: "2026-12-10" }));

  assert.equal(deniedOutcome.kind, "refused");
  assert.equal(deniedOutcome.decision.reason, "not_officer");
  assert.equal(deniedWrapped.memberChecks(), 1);
  assert.equal(deniedWrapped.absenceReads(), 0);

  const reversedWrapped = wrapDb(world.d1);
  const reversedOutcome = await runTestEffect({ DB: reversedWrapped.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }, { from: "2026-12-20", to: "2026-12-10" }));

  assert.equal(reversedOutcome.kind, "refused");
  assert.equal(reversedOutcome.decision.reason, "reversed_dates");
  assert.equal(reversedWrapped.memberChecks(), 1);
  assert.equal(reversedWrapped.absenceReads(), 0);

  const accessErr = new Error("access down");
  const accessFail = wrapDb(world.d1, { onMemberCheck: () => { throw accessErr; } });
  const accessOutcome = await runTestEffect({ DB: accessFail.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }));

  assert.equal(accessOutcome.kind, "unavailable_evidence");
  assert.equal(accessOutcome.decision.reason, "access");
  assert.ok(accessOutcome.cause instanceof D1Failed);
  assert.equal(accessOutcome.cause.operation, "membership.isServingOfficer");
  assert.equal(accessOutcome.cause.cause, accessErr);
  assert.equal(accessFail.absenceReads(), 0);
  await assert.rejects(boundTool(accessFail.db, guildTimeOffTool(OFFICER, NOW_CST)).run("{}"), { message: GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE });

  const prepareAccessFail = wrapDb(world.d1, { onPrepare: () => { throw new Error("prepare down"); } });
  const prepareOutcome = await runTestEffect({ DB: prepareAccessFail.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }));

  assert.equal(prepareOutcome.kind, "unavailable_evidence");
  assert.equal(prepareOutcome.decision.reason, "access");

  const readErr = new Error("read down");
  const readFail = wrapDb(world.d1, { onAbsenceRead: () => { throw readErr; } });
  const readOutcome = await runTestEffect({ DB: readFail.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }));

  assert.equal(readOutcome.kind, "unavailable_evidence");
  assert.equal(readOutcome.decision.reason, "read");
  assert.ok(readOutcome.cause instanceof D1Failed);
  assert.equal(readOutcome.cause.operation, "membership.readGuildTimeOff");
  assert.equal(readOutcome.cause.cause, readErr);
  await assert.rejects(boundTool(readFail.db, guildTimeOffTool(OFFICER, NOW_CST)).run("{}"), { message: GUILD_TIME_OFF_UNAVAILABLE_MESSAGE });

  const leaseAccessErr = new LeaseLost("closed on access");
  const leaseAccess = wrapDb(world.d1, { onMemberCheck: () => { throw leaseAccessErr; } });

  await assert.rejects(runTestEffect({ DB: leaseAccess.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST })), error => error === leaseAccessErr);
  await assert.rejects(boundTool(leaseAccess.db, guildTimeOffTool(OFFICER, NOW_CST)).run("{}"), error => error === leaseAccessErr);

  const leaseReadErr = new LeaseLost("closed on read");
  const leaseRead = wrapDb(world.d1, { onAbsenceRead: () => { throw leaseReadErr; } });

  await assert.rejects(runTestEffect({ DB: leaseRead.db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST })), error => error === leaseReadErr);
  await assert.rejects(boundTool(leaseRead.db, guildTimeOffTool(OFFICER, NOW_CST)).run("{}"), error => error === leaseReadErr);
  await assert.rejects(runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: " ", now: NOW_CST })), /empty/u);

  const firstPaused = deferred();
  const releaseFirst = deferred();
  const causeA = new Error("guild-cause-a");
  const causeB = new Error("guild-cause-b");

  const firstCall = runTestEffect({ DB: wrapDb(world.d1, {
    onAbsenceRead: async () => {
      firstPaused.resolve();
      await releaseFirst.promise;
      throw causeA;
    },
  }).db }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }));

  await firstPaused.promise;
  const secondOutcome = await runTestEffect({ DB: wrapDb(world.d1, { onAbsenceRead: () => { throw causeB; } }).db }, runGuildTimeOff({ memberId: GM, now: NOW_CST }));

  releaseFirst.resolve();
  const firstOutcome = await firstCall;

  assert.ok(firstOutcome.kind === "unavailable_evidence" && firstOutcome.cause instanceof D1Failed && firstOutcome.cause.cause === causeA);
  assert.ok(secondOutcome.kind === "unavailable_evidence" && secondOutcome.cause instanceof D1Failed && secondOutcome.cause.cause === causeB);

  const rawRange = await runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }, { from: "2026-12-16" }));

  assert.equal(rawRange.kind, "loaded");
  assert.deepEqual(rawRange.decision.range, { from: "2026-12-16", to: null });

  const rawInvalid = await runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }, null));

  assert.equal(rawInvalid.kind, "invalid");

  const invalidEffect = await runTestEffect({ DB: world.d1 }, runGuildTimeOff({ memberId: OFFICER, now: NOW_CST }, { from: "2026-02-30" }));

  assert.equal(invalidEffect.kind, "invalid");
});

test("handleAgentTool propagates LeaseLost (409), unavailable_evidence, and mid-call demotion", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const officer = fixtureId("member.m02");
  const member = fixtureId("member.m07");

  stack.database.prepare("UPDATE members SET rank = 'officer', duties = '[\"raid_lead\"]', left_at = NULL WHERE id = ?").run(officer);
  stack.database.prepare("UPDATE characters SET first_name = 'Cedar', last_name = 'Pine' WHERE member_id = ? AND is_main = 1").run(member);
  stack.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at) VALUES (?, '2026-12-20', '2026-12-22', 'work', ?)").run(member, NOW_CST);

  const channel = stack.sim.openDm(officer);
  const runId = stack.sim.say(channel, officer, "who is away");

  await stack.hook(runId, channel, officer, "who is away", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run("2026-12-17T04:00:00.000Z", runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: officer, guild: STACK_GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW_CST) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const invokeApi = async (db: D1Database, callId: string, args = "{}") => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/guild_time_off", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW_CST));

    return { status: response.status, body: decodeToolApi(await response.json()) };
  };

  const handler = t.mock.method(guildTimeOff, "handler");
  const empty = await invokeApi(stack.env.DB, "empty", '{"from":"2099-01-01","to":"2099-01-01"}');

  assert.equal(empty.body.isError, false);
  assert.equal(handler.mock.callCount(), 1, "handleAgentTool must run guildTimeOff.handler once");
  assert.deepEqual(decodeEmptyBody(JSON.parse(empty.body.text)), { count: 0, notices: [] });

  const invalidApi = await invokeApi(stack.env.DB, "call-invalid", '{"from":"2026-02-30"}');

  assert.equal(invalidApi.status, 200);
  assert.deepEqual(invalidApi.body, { text: JSON.stringify({ error: GUILD_TIME_OFF_INVALID_MESSAGE }), isError: false });
  assert.equal(handler.mock.callCount(), 1, "invalid handleAgentTool guild_time_off input must not run guildTimeOff.handler");

  const accessFail = wrapDb(stack.env.DB, { onMemberCheck: () => { throw new Error("access down"); } });
  const unchecked = await invokeApi(accessFail.db, "access");

  assert.deepEqual(unchecked.body, { text: JSON.stringify({ error: GUILD_TIME_OFF_ACCESS_UNAVAILABLE_MESSAGE }), isError: true });
  assert.equal(accessFail.absenceReads(), 0);

  const readFail = wrapDb(stack.env.DB, { onAbsenceRead: () => { throw new Error("read down"); } });
  const unavailable = await invokeApi(readFail.db, "call-1");

  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.body, { text: JSON.stringify({ error: GUILD_TIME_OFF_UNAVAILABLE_MESSAGE }), isError: true });

  const leaseFail = wrapDb(stack.env.DB, { onAbsenceRead: () => { throw new LeaseLost("closed"); } });
  const closed = await invokeApi(leaseFail.db, "call-2");

  assert.equal(closed.status, 409);
  assert.deepEqual(closed.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true });

  const race = wrapDb(stack.env.DB, {
    onAbsenceRead: () => {
      stack.database.prepare("UPDATE members SET rank = 'raider' WHERE id = ?").run(officer);
    },
  });

  const demoted = await invokeApi(race.db, "call-3");

  assert.equal(demoted.status, 200);
  assert.deepEqual(demoted.body, { text: JSON.stringify({ error: GUILD_TIME_OFF_DENIED_MESSAGE }), isError: false });
  assert.equal(demoted.body.text.includes("Cedar"), false);
  assert.equal(handler.mock.callCount(), 5, "each valid handleAgentTool guild_time_off call must run guildTimeOff.handler once");
});

test("the guild time-off adapter delegates the guarded read to core", () => {
  const adapterSource = readSource("../src/agent-time-off.ts");

  const capabilityCode = readSource("../src/capabilities/away.ts")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/.*$/gmu, "");

  assert.equal(/\bprepare\s*\(|\bSELECT\b|\bFROM\s+absences\b/iu.test(adapterSource), false);
  assert.match(adapterSource, /\breadGuildTimeOff\b/u);
  assert.equal(/\bagent-time-off\b|\bD1Database\b|\breadGuildTimeOff\b|\bisServingOfficer\b/u.test(capabilityCode), false);
  assert.equal(/\bevaluateGuildTimeOff\b/u.test(capabilityCode), false);
  assert.equal(/from "zod"|\.\/action\.ts/u.test(capabilityCode), false);
  assert.equal(/\bevaluateGuildTimeOff\b|\bgetGuildTimeOff\b/u.test(adapterSource), false);
});

test("guildTimeOffContract pins leap dates, and strict own keys", async () => {
  const first = guildTimeOffContract.parameters;

  assert.deepEqual(guildTimeOffContract.access, { access: "read", who: "officer", where: "officers", private: true });
  assert.equal(agentToolDefinitions("member").some(entry => entry.function.name === "guild_time_off"), false);
  assert.deepEqual(
    agentToolDefinitions("officer").find(entry => entry.function.name === "guild_time_off")?.function.parameters,
    first,
  );

  const seen: string[] = [];

  const services = Context.make(GuildTimeOffAccess, {
    authorize: () => Effect.succeed({
      memberId: OFFICER,
      list: request => {
        seen.push(`${request.from}..${request.to}`);

        return Effect.succeed({ status: "ok", notices: [], truncated: false });
      },
    }),
  }).pipe(Context.add(RequestTime, { now: NOW_CST }));

  for (const valid of ["0000-02-29", "2000-02-29", "2024-02-29", "2400-02-29", "2026-02-28", "2026-04-30", "9999-12-31"]) {
    const ok = await run(guildTimeOff, { from: valid, to: valid }, services);

    assert.ok(Result.isSuccess(ok), valid);
  }

  assert.equal(seen.length, 7);

  const protoInput: Schema.Json = JSON.parse('{"from":"2026-12-16","__proto__":{}}');
  const inheritedExtra: Schema.Json = Object.assign(Object.create({ extra: 1 }), { from: "2026-12-16" });

  const unused = Context.make(GuildTimeOffAccess, {
    authorize: () => assert.fail("invalid input must not authorize"),
  }).pipe(Context.add(RequestTime, { now: NOW_CST }));

  for (const invalidDate of ["1900-02-29", "2100-02-29", "2026-02-29", "2026-02-30", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "2026-1-1", " 2026-01-01", "2026-01-01T00:00:00Z"]) {
    const failed = await run(guildTimeOff, { from: invalidDate }, unused);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, invalidDate);
  }

  for (const bad of [{ extra: 1 }, protoInput, inheritedExtra, { to: "2026-02-29" }] as const) {
    const failed = await run(guildTimeOff, bad, unused);

    assert.ok(Result.isFailure(failed) && failed.failure instanceof InvalidInput, JSON.stringify(bad));
  }
});
