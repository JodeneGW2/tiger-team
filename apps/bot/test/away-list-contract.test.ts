import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { awayList, whoami } from "../src/domain/member-commands.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { MAX_AWAY_LIST } from "../src/stores/member-policy.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openFixture } from "./core/addon-fixture.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID as STACK_GUILD_ID, fixtureId } from "../corpus/world.ts";
import { buildCalendarReply, handleCalendarRequest, type CalendarEnv } from "../src/addon-calendar.ts";
import { awayTools } from "../src/agent-away.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import { prepareAgentTool } from "../src/agent-tools-api.ts";
import { myTimeOffTool, runAwayList } from "../src/away-list-action.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import {
  AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE,
  AWAY_LIST_UNAVAILABLE_MESSAGE,
  AWAY_REASONS,
  AwayListReadError,
  type MyTimeOffNotice,
} from "../src/capabilities/away-data.ts";
import {
  AWAY_LIST_NOT_MEMBER_MESSAGE,
  AwayListAccess,
  AwayListDenied,
  AwayListEvidenceUnavailable,
  AwayListRequest,
  myTimeOff,
  myTimeOffContract,
  projectMyTimeOffTool,
  type AuthorizedAwayList,
  type AwayListSource,
} from "../src/capabilities/away-list.ts";
import { RequestTime } from "../src/capabilities/contract.ts";
import { IgnoredArguments } from "../src/capabilities/effect-parameters.ts";
import type { EventActor, EventMemberEnv } from "../src/events-access.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runTestEffect, type WithDb, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";
import { boundRun, boundTool, boundTools } from "./bound-tools.ts";

const NOW_CST = "2026-12-17T03:00:00.000Z";

const NOW_CDT = "2026-07-02T04:30:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const GUILD = "200000000000000001";

const GM = "510000000000000001";

const OFFICER = "510000000000000002";

const RAIDER = "510000000000000003";

const FOUNDING = "510000000000000004";

const TRIAL = "510000000000000005";

const RESERVE = "510000000000000006";

const MEMBER = "510000000000000007";

const OTHER = "510000000000000008";

const FORMER = "510000000000000009";

const APPLICANT = "510000000000000010";

const UNKNOWN = "510000000000000099";

const RAID_RANK_IDS = [GM, OFFICER, RAIDER, FOUNDING, TRIAL, RESERVE] as const;

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const chatReplySchema = Schema.Struct({
  today: Schema.String,
  count: Schema.Int,
  more: Schema.Int,
  notices: Schema.Array(Schema.Struct({
    noticeId: Schema.String,
    from: Schema.String,
    to: Schema.String,
    reason: Schema.Literals(AWAY_REASONS),
  })),
});

const calendarSnapshotSchema = looseStruct({
  schema: Schema.Literal(1),
  away: Schema.Array(Schema.Struct({
    id: Schema.String,
    from: Schema.String,
    to: Schema.String,
    reason: Schema.Literals(AWAY_REASONS),
  })),
});

interface DbHooks {
  readonly onPrepare?: (query: string) => void;
  readonly onMemberProfile?: (query: string, count: number) => Promise<void> | void;
  readonly onAbsenceRead?: (query: string, count: number) => Promise<void> | void;
}

function wrapDb(base: D1Database, hooks: DbHooks = {}) {
  let memberProfiles = 0;
  let absenceReads = 0;

  const isMemberProfile = (query: string) => query.includes("FROM members") && query.includes("survey_optout");

  const isAbsenceRead = (query: string) => query.includes("FROM absences") && query.includes("to_date >=");

  const wrapStatement = (query: string, statement: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values: D1Value[]) => wrapStatement(query, statement.bind(...values)),
    run: (): Promise<D1Result> => statement.run(),
    first: async <T extends object>() => {

      if (isMemberProfile(query)) {
        memberProfiles += 1;
        await hooks.onMemberProfile?.(query, memberProfiles);
      }

      return statement.first<T>();
    },
    all: async <T extends object>() => {

      if (isAbsenceRead(query)) {
        absenceReads += 1;
        await hooks.onAbsenceRead?.(query, absenceReads);
      }

      return statement.all<T>();
    },
  });

  const db: D1Database = {
    prepare: query => {
      hooks.onPrepare?.(query);

      return wrapStatement(query, base.prepare(query));
    },
  };

  return {
    db,
    memberProfiles: () => memberProfiles,
    absenceReads: () => absenceReads,
  };
}

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();

  const addMember = database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)",
  );

  addMember.run(GM, "GM", "gm", JOINED, null);
  addMember.run(OFFICER, "Officer", "officer", JOINED, null);
  addMember.run(RAIDER, "Raider", "raider", JOINED, null);
  addMember.run(FOUNDING, "Founding", "founding", JOINED, null);
  addMember.run(TRIAL, "Trial", "trial", JOINED, null);
  addMember.run(RESERVE, "Reserve", "reserve", JOINED, null);
  addMember.run(MEMBER, "Member", "member", JOINED, null);
  addMember.run(OTHER, "Other", "raider", JOINED, null);
  addMember.run(FORMER, "Former", "raider", JOINED, "2026-06-01T00:00:00.000Z");
  addMember.run(APPLICANT, "Applicant", "applicant", JOINED, null);

  const addAbsence = (
    memberId: string,
    fromDate: string,
    toDate: string,
    reasonClass: string | null = "travel",
    removalToken: string | null = `tok-${crypto.randomUUID().slice(0, 8)}`,
  ): number => {
    const info = database.prepare(
      "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, removal_token) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(memberId, fromDate, toDate, reasonClass, JOINED, removalToken);

    return Number(info.lastInsertRowid);
  };

  return { database, d1, addAbsence, close: () => database.close() };
}

function fakeDbReturning(results: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    first: async () => null,
    all: async <T extends object>() => ({
      // SAFETY: test fixture supplies explicit malformed rows to verify owner row validation.
      results: [...results] as T[],
    }),
  };

  return { prepare: () => statement };
}

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

function makeNotice(index: number): MyTimeOffNotice {
  const day = String(index).padStart(2, "0");

  return {
    noticeId: `tok-${day}`,
    from: `2026-12-${day}`,
    to: `2026-12-${day}`,
    reason: "work",
  };
}

function emptyObjects(): EventNamespace {
  const stub: EventObjectStub = {
    wake: async () => undefined,
    peekCreate: async () => null,
    read: async () => null,
    create: async () => assert.fail("unused"),
    signup: async () => assert.fail("unused"),
    edit: async () => assert.fail("unused"),
    transition: async () => assert.fail("unused"),
  };

  return { getByName: () => stub };
}

function calendarDiscord(memberId: string): typeof fetch {
  return async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: "0" }]);

    if (path === `/guilds/${GUILD}/channels`) return Response.json([]);

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: "590000000000000099" });

    if (path === `/guilds/${GUILD}/members/${memberId}`) {
      return Response.json({ user: { id: memberId, username: "Caller" }, roles: [] });
    }

    return new Response("{}", { status: 404 });
  };
}

test("awayList checks active membership and raid rank in one owner statement and enforces scope, dates, tokens, cap, and exact-date lookup", async t => {
  const world = seedWorld();

  t.after(() => world.close());

  for (const id of [...RAID_RANK_IDS, MEMBER, OTHER, FORMER, APPLICANT]) {
    world.addAbsence(id, "2026-12-20", "2026-12-21", "work", `tok-${id.slice(-2)}`);
  }

  for (const id of RAID_RANK_IDS) {
    const wrapped = wrapDb(world.d1);
    const result = await runTestEffect(wrapped.db, awayList({ member_id: id }, { now: NOW_CST }));

    assert.equal(wrapped.memberProfiles(), 0, `${id}: owner awayList must not pre-read profile separately`);
    assert.equal(wrapped.absenceReads(), 1, `${id}: owner awayList must run one guarded read`);
    assert.ok(result !== null, id);
    assert.equal(result.absences.length, 1, id);
    assert.equal(result.omittedCount, 0, id);
    assert.equal(result.absences[0]?.removalToken, `tok-${id.slice(-2)}`, id);
  }

  const plainWrapped = wrapDb(world.d1);

  assert.deepEqual(
    await runTestEffect(plainWrapped.db, awayList({ member_id: MEMBER }, { now: NOW_CST })),
    { absences: [], omittedCount: 0 },
  );
  assert.equal(plainWrapped.memberProfiles(), 0);
  assert.equal(plainWrapped.absenceReads(), 1);

  for (const denied of [FORMER, APPLICANT, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);

    assert.equal(await runTestEffect(wrapped.db, awayList({ member_id: denied }, { now: NOW_CST })), null, denied);
    assert.equal(wrapped.memberProfiles(), 0, denied);
    assert.equal(wrapped.absenceReads(), 1, denied);
  }

  world.database.prepare("DELETE FROM absences").run();
  world.addAbsence(RAIDER, "2026-12-10", "2026-12-15", "work", "tok-past");
  world.addAbsence(RAIDER, "2026-12-16", "2026-12-16", "medical", "tok-today");
  const legacyId = world.addAbsence(RAIDER, "2026-12-16", "2026-12-18", null, null);

  world.addAbsence(OTHER, "2026-12-16", "2026-12-20", "family", "tok-other");

  const cst = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, { now: NOW_CST }));

  assert.ok(cst !== null);
  assert.equal(cst.omittedCount, 0);
  assert.deepEqual(
    cst.absences.map(item => ({ token: item.removalToken, from: item.fromDate, to: item.toDate, reason: item.reasonClass })),
    [
      { token: "tok-today", from: "2026-12-16", to: "2026-12-16", reason: "other" },
      { token: `legacy-${legacyId}`, from: "2026-12-16", to: "2026-12-18", reason: "other" },
    ],
  );

  world.database.prepare("DELETE FROM absences").run();
  world.addAbsence(RAIDER, "2026-07-01", "2026-07-01", "travel", "tok-cdt");

  const cdt = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, { now: NOW_CDT }));

  assert.equal(cdt?.absences.length, 1);
  assert.equal(cdt?.absences[0]?.removalToken, "tok-cdt");

  world.database.prepare("DELETE FROM absences").run();

  for (let i = 1; i <= MAX_AWAY_LIST; i += 1) {
    const day = String(i + 16).padStart(2, "0");

    world.addAbsence(RAIDER, `2026-12-${day}`, `2026-12-${day}`, "work", `tok-cap-${day}`);
  }

  const exactEight = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, { now: NOW_CST }));

  assert.equal(exactEight?.absences.length, 8);
  assert.equal(exactEight?.omittedCount, 0);

  world.addAbsence(RAIDER, "2026-12-25", "2026-12-25", "travel", "tok-cap-25");

  const nine = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, { now: NOW_CST }));

  assert.equal(nine?.absences.length, 8);
  assert.equal(nine?.omittedCount, 1);

  world.addAbsence(RAIDER, "2026-12-26", "2026-12-26", "family", "tok-cap-26");
  world.addAbsence(RAIDER, "2026-12-27", "2026-12-27", "other", "tok-cap-27");

  const eleven = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, { now: NOW_CST }));

  assert.equal(eleven?.absences.length, 8);
  assert.equal(eleven?.omittedCount, 3);

  const exactBeyond = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, {
    now: NOW_CST,
    dates: { from: "2026-12-27", to: "2026-12-27" },
  }));

  assert.equal(exactBeyond?.absences.length, 1);
  assert.equal(exactBeyond?.absences[0]?.removalToken, "tok-cap-27");
  assert.equal(exactBeyond?.omittedCount, 0);

  world.addAbsence(RAIDER, "2026-12-27", "2026-12-27", "work", "tok-cap-27-dup");

  const exactDuplicate = await runTestEffect(world.d1, awayList({ member_id: RAIDER }, {
    now: NOW_CST,
    dates: { from: "2026-12-27", to: "2026-12-27" },
  }));

  assert.equal(exactDuplicate?.absences.length, 1);
  assert.equal(exactDuplicate?.absences[0]?.removalToken, "tok-cap-27");
  assert.equal(exactDuplicate?.omittedCount, 1);

  world.addAbsence(MEMBER, "2026-12-27", "2026-12-27", "work", "tok-plain-27");
  world.addAbsence(FORMER, "2026-12-27", "2026-12-27", "work", "tok-former-27");

  assert.deepEqual(
    await runTestEffect(world.d1, awayList({ member_id: MEMBER }, { now: NOW_CST, dates: { from: "2026-12-27", to: "2026-12-27" } })),
    { absences: [], omittedCount: 0 },
  );
  assert.equal(
    await runTestEffect(world.d1, awayList({ member_id: FORMER }, { now: NOW_CST, dates: { from: "2026-12-27", to: "2026-12-27" } })),
    null,
  );

  await assert.rejects(runTestEffect(world.d1, awayList({ member_id: "" }, { now: NOW_CST })), /must not be empty/u);
  await assert.rejects(runTestEffect(world.d1, awayList({ member_id: "   " }, { now: NOW_CST })), /must not be empty/u);

  const malformedCases: readonly (readonly object[])[] = [
    [{ caller_rank: "applicant", id: null, removal_token: null, from_date: null, to_date: null, reason_class: null, created_at: null }],
    [
      { caller_rank: "raider", id: null, removal_token: null, from_date: null, to_date: null, reason_class: null, created_at: null },
      { caller_rank: "raider", id: 1, removal_token: "t1", from_date: "2026-12-20", to_date: "2026-12-20", reason_class: "work", created_at: JOINED },
    ],
    [{ caller_rank: "raider", id: null, removal_token: null, from_date: "2026-12-20", to_date: null, reason_class: null, created_at: null }],
    [{ caller_rank: "member", id: 1, removal_token: "t1", from_date: "2026-12-20", to_date: "2026-12-20", reason_class: "work", created_at: JOINED }],
    [
      { caller_rank: "raider", id: 1, removal_token: "t1", from_date: "2026-12-20", to_date: "2026-12-20", reason_class: "work", created_at: JOINED },
      { caller_rank: "officer", id: 2, removal_token: "t2", from_date: "2026-12-21", to_date: "2026-12-21", reason_class: "work", created_at: JOINED },
    ],
    [{ caller_rank: "raider", id: 1, removal_token: "t1", from_date: null, to_date: "2026-12-20", reason_class: "work", created_at: JOINED }],
    [{ caller_rank: "raider", id: 1, removal_token: "", from_date: "2026-12-20", to_date: "2026-12-20", reason_class: "work", created_at: JOINED }],
    [{ caller_rank: "raider", id: 1.5, removal_token: "t1", from_date: "2026-12-20", to_date: "2026-12-20", reason_class: "work", created_at: JOINED }],
  ];

  for (const rows of malformedCases) {
    await assert.rejects(
      runTestEffect(fakeDbReturning(rows), awayList({ member_id: RAIDER }, { now: NOW_CST })),
      /unverified|inconsistent|incomplete|non-raid/u,
      JSON.stringify(rows),
    );
  }
});

test("myTimeOff Effect capability separates loaded, empty, non-raid empty, refused, unavailable_evidence, and cap invariants", async () => {
  assert.equal(myTimeOffContract.name, "my_time_off");
  assert.deepEqual(myTimeOffContract.access, AGENT_TOOLS.my_time_off);
  assert.deepEqual(myTimeOffContract.annotations, {
    readOnly: true,
    destructive: false,
    idempotent: true,
    openWorld: false,
  });

  const descriptor = Object.getOwnPropertyDescriptor(myTimeOffContract, "parameters");

  assert.equal(descriptor?.get !== undefined, true, "parameters must stay a lazy getter");
  const firstParams = myTimeOffContract.parameters;

  assert.equal(myTimeOffContract.parameters, firstParams);
  assert.deepEqual(firstParams, { type: "object", properties: {}, additionalProperties: false });

  const servicesOf = (
    authorize: () => Effect.Effect<AuthorizedAwayList, AwayListDenied | AwayListEvidenceUnavailable>,
    source: AwayListSource = "chat",
    now = NOW_CST,
  ) =>
    Context.make(AwayListAccess, { authorize })
      .pipe(Context.add(AwayListRequest, { source }))
      .pipe(Context.add(RequestTime, { now }));

  const empty = await invoke(myTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: RAIDER,
    rank: "raider",
    list: () => Effect.succeed({ status: "ok", notices: [], omittedCount: 0 }),
  })));

  assert.deepEqual(empty, {
    outcome: "empty",
    source: "chat",
    today: "2026-12-16",
    count: 0,
    more: 0,
    notices: [],
  });

  const ignored = await run(myTimeOff, { memberId: OTHER, extra: 1 }, servicesOf(() => Effect.succeed({
    memberId: MEMBER,
    rank: "member",
    list: () => assert.fail("non-raid rank must not call list"),
  }), "addon"));

  assert.ok(Result.isSuccess(ignored));
  assert.deepEqual(ignored.success, {
    outcome: "empty",
    source: "addon",
    today: "2026-12-16",
    count: 0,
    more: 0,
    notices: [],
  });

  const capped = await invoke(myTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: RAIDER,
    rank: "raider",
    list: () => Effect.succeed({
      status: "ok",
      notices: Array.from({ length: 10 }, (_, index) => makeNotice(index + 17)),
      omittedCount: 0,
    }),
  })));

  assert.equal(capped.outcome, "loaded");
  assert.equal(capped.count, 8);
  assert.equal(capped.more, 1);
  assert.equal(capped.notices.length, 8);

  for (const inconsistent of [
    { notices: [], omittedCount: 1 },
    { notices: [makeNotice(17)], omittedCount: 1 },
    { notices: [makeNotice(17)], omittedCount: -1 },
    { notices: Array.from({ length: 8 }, (_, index) => makeNotice(index + 17)), omittedCount: 1.5 },
  ]) {
    const decision = await invoke(myTimeOff, {}, servicesOf(() => Effect.succeed({
      memberId: RAIDER,
      rank: "raider",
      list: () => Effect.succeed({ status: "ok", ...inconsistent }),
    })));

    assert.deepEqual(decision, {
      outcome: "unavailable_evidence",
      source: "chat",
      reason: "read",
      message: AWAY_LIST_UNAVAILABLE_MESSAGE,
    }, JSON.stringify(inconsistent));
  }

  const deniedAtRead = await invoke(myTimeOff, {}, servicesOf(() => Effect.succeed({
    memberId: RAIDER,
    rank: "raider",
    list: () => Effect.succeed({ status: "not_member" }),
  })));

  assert.deepEqual(deniedAtRead, {
    outcome: "refused",
    source: "chat",
    reason: "not_member",
    status: 403,
    message: AWAY_LIST_NOT_MEMBER_MESSAGE,
  });

  const accessDown = await invoke(myTimeOff, {}, servicesOf(() => Effect.fail(new AwayListEvidenceUnavailable({
    reason: "access",
    message: AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE,
  })), "addon"));

  assert.deepEqual(accessDown, {
    outcome: "unavailable_evidence",
    source: "addon",
    reason: "access",
    message: AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE,
  });

  await assert.rejects(
    invoke(myTimeOff, {}, servicesOf(() => Effect.succeed({
      memberId: "   ",
      rank: "raider",
      list: () => assert.fail("empty memberId must not list"),
    }))),
    /empty memberId/u,
  );
});

test("chat my_time_off and installer calendar snapshot project equivalent wire shapes from the same decision", async t => {
  const fixture = await openFixture();

  t.after(() => fixture.database.close());

  const insertMember = fixture.database.prepare(
    "INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)",
  );

  insertMember.run(RAIDER, "Raider", "raider", JOINED);
  insertMember.run(MEMBER, "Member", "member", JOINED);
  insertMember.run(OTHER, "Other", "raider", JOINED);

  const insertAbsence = fixture.database.prepare(
    "INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, removal_token) VALUES (?, ?, ?, ?, ?, ?)",
  );

  for (let i = 1; i <= 9; i += 1) {
    const day = String(i + 16).padStart(2, "0");

    insertAbsence.run(RAIDER, `2026-12-${day}`, `2026-12-${day}`, i === 1 ? "medical" : "work", JOINED, i === 2 ? null : `tok-${day}`);
  }

  insertAbsence.run(MEMBER, "2026-12-20", "2026-12-21", "travel", JOINED, "tok-plain-hidden");
  insertAbsence.run(OTHER, "2026-12-20", "2026-12-21", "family", JOINED, "tok-other-hidden");

  const built = (await boundTools(fixture.d1, awayTools({ requester: RAIDER, now: NOW_CST })))
    .find(item => item.definition.function.name === "my_time_off");

  assert.ok(built !== undefined);

  const tool = {
    definition: built.definition,
    run: boundRun(fixture.d1, () => awayTools({ requester: RAIDER, now: NOW_CST }), 0),
  };

  assert.deepEqual(tool.definition, toolDefinition(myTimeOffContract));
  assert.equal(tool.definition.function.parameters, toolDefinition(myTimeOffContract).function.parameters);
  assert.deepEqual(
    agentToolDefinitions("member").find(entry => entry.function.name === "my_time_off")?.function.parameters,
    myTimeOffContract.parameters,
  );
  assert.deepEqual(
    agentToolDefinitions("officer").find(entry => entry.function.name === "my_time_off")?.function.parameters,
    myTimeOffContract.parameters,
  );

  const handler = t.mock.method(myTimeOff, "handler");
  const adapter = await runTestEffect({ DB: fixture.d1 }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

  assert.equal(adapter.kind, "loaded");
  assert.equal(handler.mock.callCount(), 1, "runAwayList must run myTimeOff.handler once");

  const rawChat = await tool.run("{");
  const chat = Schema.decodeUnknownSync(chatReplySchema, strictFields)(JSON.parse(rawChat));

  assert.equal(handler.mock.callCount(), 2, "awayTools my_time_off must run myTimeOff.handler once");

  assert.deepEqual(Object.keys(chat), ["today", "count", "more", "notices"]);
  assert.equal("outcome" in chat, false);
  assert.equal("source" in chat, false);
  assert.equal(chat.today, "2026-12-16");
  assert.equal(chat.count, 8);
  assert.equal(chat.more, 1);
  assert.deepEqual(Object.keys(chat.notices[0] ?? {}), ["noticeId", "from", "to", "reason"]);
  assert.equal(chat.notices[0]?.reason, "other");
  assert.match(chat.notices[1]?.noticeId ?? "", /^legacy-\d+$/u);
  assert.equal(rawChat.includes("tok-25"), false);
  assert.equal(rawChat.includes("tok-other-hidden"), false);

  const key = (await fixture.memberInstall(RAIDER)).update_key;

  const env: WithDb<CalendarEnv> = {
    DB: fixture.d1,
    FORM_SECRET: "x".repeat(32),
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    EVENT_OBJECT: emptyObjects(),
  };

  const response = await runTestEffect(env, handleCalendarRequest(
    new Request("https://tigerteam.gg/api/addon/calendar", {
      headers: { authorization: `Bearer ${key}`, "CF-Connecting-IP": "203.0.113.10" },
    }),
    env,
    NOW_CST,
    withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit()),
  ));

  assert.equal(response.status, 200);
  assert.equal(handler.mock.callCount(), 3, "handleCalendarRequest must run myTimeOff.handler once");
  const snapshot = Schema.decodeUnknownSync(calendarSnapshotSchema)(await response.json());

  assert.deepEqual(
    snapshot.away,
    chat.notices.map(item => ({ id: item.noticeId, from: item.from, to: item.to, reason: item.reason })),
  );

  const plainChat = Schema.decodeUnknownSync(chatReplySchema, strictFields)(JSON.parse(await boundTool(fixture.d1, myTimeOffTool(MEMBER, NOW_CST)).run("{}")));

  assert.equal(handler.mock.callCount(), 4, "myTimeOffTool must run myTimeOff.handler once");
  assert.deepEqual(plainChat, { today: "2026-12-16", count: 0, more: 0, notices: [] });

  const plainKey = (await fixture.memberInstall(MEMBER)).update_key;

  const plainRes = await runTestEffect(env, handleCalendarRequest(
    new Request("https://tigerteam.gg/api/addon/calendar", {
      headers: { authorization: `Bearer ${plainKey}`, "CF-Connecting-IP": "203.0.113.11" },
    }),
    env,
    NOW_CST,
    withDiscordGlobalLimit(calendarDiscord(MEMBER), createDiscordGlobalLimit()),
  ));

  assert.equal(plainRes.status, 200);
  assert.equal(handler.mock.callCount(), 5, "non-raid handleCalendarRequest must run myTimeOff.handler once");
  assert.deepEqual(Schema.decodeUnknownSync(calendarSnapshotSchema)(await plainRes.json()).away, []);
});

test("whoami counts every hidden raid and character", async t => {
  const world = seedWorld();
  t.after(world.close);

  for (let i = 1; i <= 13; i += 1) {
    world.database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, 'Star', 'warrior', 'arms', 'melee', 0)").run(RAIDER, `Test${i}`);
  }

  for (let i = 1; i <= 8; i += 1) {
    world.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, size, status) VALUES (?, ?, 'Hyjal Summit', 20, 'planned')").run(`2027-01-0${i}T02:00:00Z`, `2027-01-0${i}T04:00:00Z`);
  }

  const profile = await runTestEffect(world.d1, whoami({ member_id: RAIDER }, { now: NOW_CST }));
  assert.deepEqual([profile?.characters.omittedCount, profile?.omittedSignups], [3, 6]);
});

test("whoami checks current membership and raid rank when it reads notices", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work", "tok-profile");

  const profile = (db: D1Database) => runTestEffect(db, whoami({ member_id: RAIDER }, { now: NOW_CST }));
  const active = await profile(world.d1);

  assert.deepEqual(active?.absences.map(row => row.removalToken), ["tok-profile"]);

  await t.test("departure withholds the profile", async () => {
    const wrapped = wrapDb(world.d1, {
      onAbsenceRead: () => {
        world.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW_CST, RAIDER);
      },
    });

    assert.equal(await profile(wrapped.db), null);
  });

  await t.test("a non-raid member keeps the profile without notices or removal tokens", async () => {
    world.database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(RAIDER);

    const wrapped = wrapDb(world.d1, {
      onAbsenceRead: () => {
        world.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(RAIDER);
      },
    });

    const demoted = await profile(wrapped.db);

    assert.deepEqual(demoted?.absences, []);
    assert.equal(demoted?.omittedAbsences, 0);
    assert.equal(demoted?.rank, "member");
  });
});

test("demotion or departure between profile pre-check and owner read discloses nothing", async t => {
  for (const seedNotice of [true, false]) {
    const demoteWorld = seedWorld();

    t.after(() => demoteWorld.close());

    if (seedNotice) demoteWorld.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work", "tok-secret-demote");

    const demoteWrapped = wrapDb(demoteWorld.d1, {
      onAbsenceRead: () => {
        demoteWorld.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(RAIDER);
      },
    });

    const demoted = await runTestEffect({ DB: demoteWrapped.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

    assert.deepEqual(demoted, {
      kind: "empty",
      decision: { outcome: "empty", source: "chat", today: "2026-12-16", count: 0, more: 0, notices: [] },
    }, `demotion seeded=${seedNotice}`);
    assert.equal(demoteWrapped.memberProfiles(), 1);
    assert.equal(demoteWrapped.absenceReads(), 1);

    for (const [label, sql] of [
      ["departure", "UPDATE members SET left_at = '2026-12-17T03:00:01.000Z' WHERE id = ?"],
      ["non-active rank", "UPDATE members SET rank = 'applicant' WHERE id = ?"],
    ] as const) {
      const world = seedWorld();

      t.after(() => world.close());

      if (seedNotice) world.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work", "tok-secret-gone");

      const wrapped = wrapDb(world.d1, {
        onAbsenceRead: () => {
          world.database.prepare(sql).run(RAIDER);
        },
      });

      const outcome = await runTestEffect({ DB: wrapped.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

      assert.deepEqual(outcome, {
        kind: "refused",
        decision: { outcome: "refused", source: "chat", reason: "not_member", status: 403, message: AWAY_LIST_NOT_MEMBER_MESSAGE },
      }, `${label} seeded=${seedNotice}`);
    }
  }

  const wireWorld = seedWorld();

  t.after(() => wireWorld.close());
  wireWorld.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work", "tok-paused");
  wireWorld.addAbsence(OTHER, "2026-12-22", "2026-12-22", "travel", "tok-active");

  const paused = deferred();
  const resume = deferred();

  const wrapped = wrapDb(wireWorld.d1, {
    onAbsenceRead: async () => {
      paused.resolve();
      await resume.promise;
    },
  });

  const pendingDeparted = boundTool(wrapped.db, myTimeOffTool(RAIDER, NOW_CST)).run("{}");

  await paused.promise;
  wireWorld.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW_CST, RAIDER);
  const activeReply = await runTestEffect({ DB: wireWorld.d1 }, runAwayList({ memberId: OTHER, source: "chat", now: NOW_CST }));

  resume.resolve();
  const raw = await pendingDeparted;

  assert.equal(raw, JSON.stringify({ error: AWAY_LIST_NOT_MEMBER_MESSAGE }));
  assert.equal(raw.includes("tok-paused"), false);
  assert.equal(activeReply.kind, "loaded");
  assert.equal(activeReply.decision.notices[0]?.noticeId, "tok-active");
});

test("adapter distinguishes missing evidence from refusal and empty, skips reads when blocked, and propagates LeaseLost", async t => {
  const world = seedWorld();

  t.after(() => world.close());
  world.addAbsence(RAIDER, "2026-12-20", "2026-12-21", "work", "tok-1");
  world.addAbsence(MEMBER, "2026-12-20", "2026-12-21", "work", "tok-plain");
  world.addAbsence(FORMER, "2026-12-20", "2026-12-21", "work", "tok-former");

  const formerWrapped = wrapDb(world.d1);
  const formerOutcome = await runTestEffect({ DB: formerWrapped.db }, runAwayList({ memberId: FORMER, source: "chat", now: NOW_CST }));

  assert.equal(formerOutcome.kind, "refused");
  assert.equal(formerWrapped.memberProfiles(), 1);
  assert.equal(formerWrapped.absenceReads(), 0);

  const memberWrapped = wrapDb(world.d1);
  const memberOutcome = await runTestEffect({ DB: memberWrapped.db }, runAwayList({ memberId: MEMBER, source: "chat", now: NOW_CST }));

  assert.equal(memberOutcome.kind, "empty");
  assert.equal(memberWrapped.memberProfiles(), 1);
  assert.equal(memberWrapped.absenceReads(), 0);

  const accessErr = new Error("sensitive-access-detail");
  const accessFail = wrapDb(world.d1, { onMemberProfile: () => { throw accessErr; } });
  const accessOutcome = await runTestEffect({ DB: accessFail.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

  assert.equal(accessOutcome.kind, "unavailable_evidence");
  assert.equal(accessOutcome.decision.reason, "access");
  assert.ok(accessOutcome.cause instanceof D1Failed);
  assert.equal(accessOutcome.cause.operation, "member-command.profile");
  assert.equal(accessOutcome.cause.cause, accessErr);
  assert.equal(accessFail.absenceReads(), 0);
  await assert.rejects(boundTool(accessFail.db, myTimeOffTool(RAIDER, NOW_CST)).run("{}"), error => {
    assert.ok(error instanceof AwayListReadError);
    assert.equal(error.message, AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE);

    return true;
  });

  const prepareFail = wrapDb(world.d1, { onPrepare: () => { throw new Error("prepare down"); } });
  const prepareOutcome = await runTestEffect({ DB: prepareFail.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

  assert.equal(prepareOutcome.kind, "unavailable_evidence");
  assert.equal(prepareOutcome.decision.reason, "access");

  const readErr = new Error("sensitive-read-detail");
  const readFail = wrapDb(world.d1, { onAbsenceRead: () => { throw readErr; } });
  const readOutcome = await runTestEffect({ DB: readFail.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

  assert.equal(readOutcome.kind, "unavailable_evidence");
  assert.equal(readOutcome.decision.reason, "read");
  assert.ok(readOutcome.cause instanceof D1Failed);
  assert.equal(readOutcome.cause.operation, "member-command.awayList");
  assert.equal(readOutcome.cause.cause, readErr);
  await assert.rejects(boundTool(readFail.db, myTimeOffTool(RAIDER, NOW_CST)).run("{}"), error => {
    assert.ok(error instanceof AwayListReadError);
    assert.equal(error.message, AWAY_LIST_UNAVAILABLE_MESSAGE);

    return true;
  });

  const leaseAccessErr = new LeaseLost("closed on access");
  const leaseAccess = wrapDb(world.d1, { onMemberProfile: () => { throw leaseAccessErr; } });

  await assert.rejects(runTestEffect({ DB: leaseAccess.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST })), error => error === leaseAccessErr);
  await assert.rejects(boundTool(leaseAccess.db, myTimeOffTool(RAIDER, NOW_CST)).run("{}"), error => error === leaseAccessErr);

  const leaseReadErr = new LeaseLost("closed on read");
  const leaseRead = wrapDb(world.d1, { onAbsenceRead: () => { throw leaseReadErr; } });

  await assert.rejects(runTestEffect({ DB: leaseRead.db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST })), error => error === leaseReadErr);
  await assert.rejects(boundTool(leaseRead.db, myTimeOffTool(RAIDER, NOW_CST)).run("{}"), error => error === leaseReadErr);

  await assert.rejects(runTestEffect({ DB: world.d1 }, runAwayList({ memberId: "  ", source: "chat", now: NOW_CST })), /empty/u);

  const firstPaused = deferred();
  const releaseFirst = deferred();
  const causeA = new Error("concurrent-cause-a");
  const causeB = new Error("concurrent-cause-b");

  const firstCall = runTestEffect({ DB: wrapDb(world.d1, {
    onAbsenceRead: async () => {
      firstPaused.resolve();
      await releaseFirst.promise;
      throw causeA;
    },
  }).db }, runAwayList({ memberId: RAIDER, source: "chat", now: NOW_CST }));

  await firstPaused.promise;
  const secondOutcome = await runTestEffect({ DB: wrapDb(world.d1, { onAbsenceRead: () => { throw causeB; } }).db }, runAwayList({ memberId: OTHER, source: "addon", now: NOW_CST }));

  releaseFirst.resolve();
  const firstOutcome = await firstCall;

  assert.ok(firstOutcome.kind === "unavailable_evidence" && firstOutcome.cause instanceof D1Failed && firstOutcome.cause.cause === causeA);
  assert.ok(secondOutcome.kind === "unavailable_evidence" && secondOutcome.cause instanceof D1Failed && secondOutcome.cause.cause === causeB);

  const actor: EventActor = { memberId: RAIDER, displayName: "Raider", roles: [], canManage: false, isOwner: false };
  const memberEnv: WithDb<EventMemberEnv> = { DB: leaseRead.db, FORM_SECRET: "x".repeat(32), DISCORD_BOT_TOKEN: "t", DISCORD_GUILD_ID: GUILD };
  const calHandler = t.mock.method(myTimeOff, "handler");

  await assert.rejects(runTestEffect(memberEnv, buildCalendarReply({ ...memberEnv, EVENT_OBJECT: emptyObjects() }, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit()), actor, NOW_CST)), error => error === leaseReadErr);
  assert.equal(calHandler.mock.callCount(), 1, "buildCalendarReply must run myTimeOff.handler once");
});

test("handleAgentTool turns away list faults into isError responses, preserves LeaseLost (409), and handles mid-call departure", async t => {
  const stack = quietStack();

  t.after(() => stack.close());
  const raider = fixtureId("member.m08");

  stack.database.prepare("UPDATE members SET rank = 'raider', left_at = NULL WHERE id = ?").run(raider);

  const channel = stack.sim.openDm(raider);
  const runId = stack.sim.say(channel, raider, "my time off");

  await stack.hook(runId, channel, raider, "my time off", null, true);
  stack.database.prepare("UPDATE bot_requests SET created_at = ? WHERE message_id = ?").run(NOW_CST, runId);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test-worker', lease_until = ? WHERE run_id = ?").run("2026-12-17T04:00:00.000Z", runId);

  const token = await signRunToken(RUN_TOKEN_SECRET, {
    v: 1, requester: raider, guild: STACK_GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW_CST) / 1_000) + RUN_TOKEN_SECONDS,
  });

  const invokeApi = async (db: D1Database, callId: string) => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/my_time_off", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW_CST));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  const handler = t.mock.method(myTimeOff, "handler");
  const empty = await invokeApi(stack.env.DB, "empty");

  assert.equal(empty.status, 200);
  assert.equal(empty.body.isError, false);
  assert.equal(handler.mock.callCount(), 1, "handleAgentTool must run myTimeOff.handler once");
  assert.deepEqual(Schema.decodeUnknownSync(chatReplySchema, strictFields)(JSON.parse(empty.body.text)), { today: "2026-12-16", count: 0, more: 0, notices: [] });

  stack.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, removal_token) VALUES (?, '2026-12-20', '2026-12-22', 'work', ?, 'tok-api-1')").run(raider, NOW_CST);

  const accessFail = wrapDb(stack.env.DB, { onMemberProfile: () => { throw new Error("secret-access-sql"); } });
  const unchecked = await invokeApi(accessFail.db, "access-fail");

  assert.equal(unchecked.status, 200);
  assert.equal(unchecked.body.isError, true);
  assert.equal(unchecked.body.text, JSON.stringify({ error: AWAY_LIST_ACCESS_UNAVAILABLE_MESSAGE }));
  assert.equal(unchecked.body.text.includes("secret-access-sql"), false);
  assert.equal(accessFail.absenceReads(), 0);

  const readFail = wrapDb(stack.env.DB, { onAbsenceRead: () => { throw new Error("secret-read-sql"); } });
  const unavailable = await invokeApi(readFail.db, "read-fail");

  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.isError, true);
  assert.equal(unavailable.body.text, JSON.stringify({ error: AWAY_LIST_UNAVAILABLE_MESSAGE }));
  assert.equal(unavailable.body.text.includes("secret-read-sql"), false);

  for (const [callId, hooks] of [
    ["lease-access", { onMemberProfile: () => { throw new LeaseLost("closed"); } }],
    ["lease-read", { onAbsenceRead: () => { throw new LeaseLost("closed"); } }],
  ] as const) {
    const leaseFail = wrapDb(stack.env.DB, hooks);
    const closed = await invokeApi(leaseFail.db, callId);

    assert.equal(closed.status, 409, callId);
    assert.deepEqual(closed.body, { text: JSON.stringify({ error: "The run is closed." }), isError: true }, callId);
  }

  const race = wrapDb(stack.env.DB, {
    onAbsenceRead: () => {
      stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW_CST, raider);
    },
  });

  const departed = await invokeApi(race.db, "departed-race");

  assert.equal(departed.status, 200);
  assert.equal(departed.body.isError, false);
  assert.equal(departed.body.text, JSON.stringify({ error: AWAY_LIST_NOT_MEMBER_MESSAGE }));
  assert.equal(departed.body.text.includes("tok-api-1"), false);
  assert.equal(handler.mock.callCount(), 6, "each handleAgentTool my_time_off call must run myTimeOff.handler once");
});

test("handleCalendarRequest returns 401 on mid-request departure, 503 on away read fault, and preserves LeaseLost", async t => {
  const makeCase = async (hooks: DbHooks, ip: string) => {
    const fixture = await openFixture();

    t.after(() => fixture.database.close());
    fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider', 'raider', '[]', ?)").run(RAIDER, JOINED);
    fixture.database.prepare("INSERT INTO absences (member_id, from_date, to_date, reason_class, created_at, removal_token) VALUES (?, '2026-12-20', '2026-12-21', 'work', ?, 'tok-cal')").run(RAIDER, JOINED);
    const key = (await fixture.memberInstall(RAIDER)).update_key;
    const wrapped = wrapDb(fixture.d1, hooks);

    const env: WithDb<CalendarEnv> = {
      DB: wrapped.db,
      FORM_SECRET: "x".repeat(32),
      DISCORD_BOT_TOKEN: "token",
      DISCORD_GUILD_ID: GUILD,
      EVENT_OBJECT: emptyObjects(),
    };

    const request = new Request("https://tigerteam.gg/api/addon/calendar", {
      headers: { authorization: `Bearer ${key}`, "CF-Connecting-IP": ip },
    });

    return { fixture, env, request, wrapped };
  };

  const departed = await makeCase({
    onAbsenceRead: () => {
      departed.fixture.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW_CST, RAIDER);
    },
  }, "203.0.113.20");

  const departedRes = await runTestEffect(departed.env, handleCalendarRequest(departed.request, departed.env, NOW_CST, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit())));

  assert.equal(departedRes.status, 401);
  assert.deepEqual(await departedRes.json(), { error: "unauthorized" });

  const demoted = await makeCase({
    onAbsenceRead: () => {
      demoted.fixture.database.prepare("UPDATE members SET rank = 'member' WHERE id = ?").run(RAIDER);
    },
  }, "203.0.113.21");

  const demotedRes = await runTestEffect(demoted.env, handleCalendarRequest(demoted.request, demoted.env, NOW_CST, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit())));

  assert.equal(demotedRes.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(calendarSnapshotSchema)(await demotedRes.json()).away, []);

  const readDown = await makeCase({
    onAbsenceRead: () => { throw new Error("away read down"); },
  }, "203.0.113.22");

  const downRes = await runTestEffect(readDown.env, handleCalendarRequest(readDown.request, readDown.env, NOW_CST, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit())));

  assert.equal(downRes.status, 503);
  assert.deepEqual(await downRes.json(), { error: "retryable" });

  const accessDown = await makeCase({
    onMemberProfile: () => { throw new Error("access down"); },
  }, "203.0.113.23");

  const accessRes = await runTestEffect(accessDown.env, handleCalendarRequest(accessDown.request, accessDown.env, NOW_CST, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit())));

  assert.equal(accessRes.status, 503);
  assert.deepEqual(await accessRes.json(), { error: "retryable" });
  assert.equal(accessDown.wrapped.absenceReads(), 0);

  const lease = await makeCase({
    onAbsenceRead: () => { throw new LeaseLost("closed"); },
  }, "203.0.113.24");

  await assert.rejects(runTestEffect(lease.env, handleCalendarRequest(lease.request, lease.env, NOW_CST, withDiscordGlobalLimit(calendarDiscord(RAIDER), createDiscordGlobalLimit()))), LeaseLost);
});

test("callers route through the shared away-list adapter, and capability stays pure", async () => {
  const agentAway = readSource("../src/agent-away.ts");
  const addonCalendar = readSource("../src/addon-calendar.ts");
  const adapter = readSource("../src/away-list-action.ts");
  const awayData = readSource("../src/capabilities/away-data.ts");

  const capabilityCode = readSource("../src/capabilities/away-list.ts")
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/.*$/gmu, "");

  for (const [name, source] of [["agent-away.ts", agentAway], ["addon-calendar.ts", addonCalendar]] as const) {
    assert.equal(/\.awayList\s*\(/u.test(source), false, `${name} must not call awayList directly`);
    assert.equal(/\bcreateMemberCommandsData\b/u.test(source), false, `${name} must not construct member commands data directly`);
  }

  assert.match(agentAway, /\bmyTimeOffTool\b/u);
  assert.match(addonCalendar, /\brunAwayList\b/u);
  assert.equal(/\bprepare\s*\(|\bSELECT\b|\bFROM\s+absences\b/iu.test(adapter), false);
  assert.match(adapter, /\.awayList\s*\(/u);
  assert.equal(/\baway-list-action\b|\bD1Database\b|\bcreateMemberCommandsData\b|\bbot-run-state\b/u.test(capabilityCode), false);
  assert.equal(/\bevaluateAwayList\b/u.test(capabilityCode), false);
  assert.equal(/from "zod"|\.\/action\.ts/u.test(capabilityCode), false);
  assert.equal(/\bevaluateAwayList\b|\bgetAwayList\b/u.test(adapter), false);
  assert.equal(/^\s*import\b/mu.test(awayData), false, "away-data.ts must stay import-free for lazy loading");

  const ignored = await runPure(projectMyTimeOffTool(() => Effect.promise(async () => ({ today: "2026-12-16", count: 0, more: 0, notices: [] }))).run("not-json"));

  assert.equal(ignored, '{"today":"2026-12-16","count":0,"more":0,"notices":[]}');
});

test("myTimeOffContract ignores every raw input value", async () => {
  const services = Context.make(AwayListAccess, {
    authorize: () => Effect.succeed({
      memberId: RAIDER,
      rank: "raider",
      list: () => Effect.succeed({ status: "ok", notices: [], omittedCount: 0 }),
    }),
  }).pipe(
    Context.add(AwayListRequest, { source: "chat" }),
    Context.add(RequestTime, { now: NOW_CST }),
  );

  const protoInput: Schema.Json = JSON.parse('{"__proto__":{},"extra":1}');

  for (const raw of [null, {}, "not-json", 123, true, [], { extra: "ignored" }, protoInput]) {
    const decoded = Schema.decodeUnknownResult(IgnoredArguments)(raw);

    assert.ok(Result.isSuccess(decoded) && decoded.success === undefined);
    const result = await run(myTimeOff, raw, services);

    assert.ok(Result.isSuccess(result));
  }

  const decodedUndefined = Schema.decodeUnknownResult(IgnoredArguments)(undefined);

  assert.ok(Result.isSuccess(decodedUndefined) && decodedUndefined.success === undefined);
});
