import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import { checkMemberCatalog, fakeDbReturning, observeMemberReads, type MemberReadHooks } from "./member-read-fixture.ts";
import { readMemberAttendance } from "../src/domain/raid-commands.ts";
import { MAX_MEMBER_ATTENDANCE_LIMIT } from "../src/stores/raid-store.ts";
import { RUN_TOKEN_SECONDS, signRunToken } from "@tiger/core/run-token";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { GUILD_ID, fixtureId } from "../corpus/world.ts";
import { withSkillPointer } from "../src/agent-catalog.ts";
import { lootGearTools } from "../src/cartridges/loot-gear/runtime.ts";
import { run as runEffect, type WithDb, runPrepared, runCapability as run, runPure } from "./run-effect.ts";

import { prepareAgentTool } from "../src/agent-tools-api.ts";
import type { RequestEnv } from "../src/bot-requests.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { toolDefinition } from "../src/capabilities/agent.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import { AttendanceBook, LootCaller, myAttendance } from "../src/capabilities/loot.ts";
import { NOT_ACTIVE, myAttendanceContract } from "../src/capabilities/loot-contracts.ts";
import { quietStack } from "./quiet-stack.ts";
import { RUN_TOKEN_SECRET } from "./agent-live/stack.ts";
import { deferred } from "./away-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-12-17T03:00:00.000Z";

const JOINED = "2026-01-01T00:00:00.000Z";

const RAIDER = "520000000000000001";

const OTHER = "520000000000000002";

const OFFICER = "520000000000000003";

const SOCIAL = "520000000000000004";

const DEPARTED = "520000000000000005";

const UNKNOWN = "520000000000000099";

const BASIS = "Attendance that an officer recorded. A raid with no row has no record yet.";

const attendanceReplySchema = Schema.Struct({
  recorded: Schema.Int,
  totals: Schema.Record(Schema.String, Schema.Int),
  raids: Schema.Array(Schema.Struct({
    raid: Schema.Int,
    title: Schema.String,
    starts_at: Schema.String,
    status: Schema.String,
    minutes: Schema.NullOr(Schema.Int),
  })),
  basis: Schema.String,
});

const toolApiSchema = Schema.Struct({
  text: Schema.String,
  isError: Schema.Boolean,
});

const isAttendanceQuery = (query: string) => /\bFROM\s+attendance\b/iu.test(query);

const wrapDb = (base: D1Database, hooks?: MemberReadHooks) => observeMemberReads(base, isAttendanceQuery, hooks);

function seedWorld() {
  const { database, d1 } = openMigratedDatabase();
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, left_at) VALUES (?, ?, ?, '[]', ?, ?)");
  insertMember.run(RAIDER, "Rowan", "raider", JOINED, null);
  insertMember.run(OTHER, "Garrick", "raider", JOINED, null);
  insertMember.run(OFFICER, "Bram", "officer", JOINED, null);
  insertMember.run(SOCIAL, "Lark", "member", JOINED, null);
  insertMember.run(DEPARTED, "Vesper", "raider", JOINED, "2026-12-01T00:00:00.000Z");

  const insertRaid = database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (?, ?, ?, ?, ?, 25, 0, 'done')");
  const insertAttendance = database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at, source) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)");
  const insertSignup = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, NULL, ?, ?)");

  return {
    database,
    d1,
    close: () => database.close(),
    addRaid: (id: number, startsAt: string, instance = "Karazhan", title = "") => {
      insertRaid.run(id, startsAt, startsAt, instance, title);
    },
    addAttendance: (raidId: number, memberId: string, status: string, minutes: number | null, source: "officer" | "addon" = "officer") => {
      insertAttendance.run(raidId, memberId, status, minutes, OFFICER, NOW, source);
    },
    addSignup: (raidId: number, memberId: string, state: string) => {
      insertSignup.run(raidId, memberId, state, NOW);
    },
  };
}

function attendanceTool(db: D1Database, requester: string) {
  // SAFETY: synthetic RequestEnv supplies only the D1 binding read by my_attendance.
  const env = { DB: db } as WithDb<RequestEnv>;

  return {
    run: async (args: string) => {
      const tool = (effectTools(db, lootGearTools(env, { requester, requestId: "synthetic-attendance", now: NOW }))).find(entry => entry.definition.function.name === "my_attendance");

      assert.ok(tool, "my_attendance tool must exist");

      return runPure(tool.run(args));
    },
  };
}

test("baseline: my_attendance keeps exact wire, ordering, title fallback, statuses, limits, and does not infer from signups", async t => {
  const world = seedWorld();
  t.after(world.close);

  world.addRaid(1, "2026-11-01T01:00:00.000Z", "Karazhan", "");
  world.addRaid(2, "2026-11-08T01:00:00.000Z", "Karazhan", "Onyx Karazhan");
  world.addRaid(3, "2026-11-08T01:00:00.000Z", "Gruul's Lair", "Tie Break Raid");
  world.addRaid(4, "2026-11-15T01:00:00.000Z", "Serpentshrine Cavern", "");
  world.addRaid(5, "2026-11-22T01:00:00.000Z", "Tempest Keep", "");
  world.addRaid(6, "2026-11-29T01:00:00.000Z", "Black Temple", "");
  world.addRaid(7, "2026-12-06T01:00:00.000Z", "Hyjal Summit", "");
  world.addRaid(8, "2026-12-13T01:00:00.000Z", "Sunwell Plateau", "");

  world.addAttendance(1, RAIDER, "present", 120, "officer");
  world.addAttendance(2, RAIDER, "late", 90, "addon");
  world.addAttendance(3, RAIDER, "left_early", 45, "officer");
  world.addAttendance(4, RAIDER, "no_show", null, "officer");
  world.addAttendance(5, RAIDER, "reserve_unused", null, "addon");
  world.addAttendance(6, RAIDER, "excused", null, "officer");
  world.addAttendance(7, RAIDER, "absent", 0, "officer");
  world.addAttendance(1, OTHER, "present", 120, "officer");
  world.addSignup(8, RAIDER, "in");
  world.addSignup(1, SOCIAL, "in");
  world.addSignup(2, SOCIAL, "late");
  world.addSignup(3, SOCIAL, "reserve");

  const raw = await attendanceTool(world.d1, RAIDER).run('{"limit":3}');
  const parsed = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(raw));

  assert.deepEqual(Object.keys(parsed), ["recorded", "totals", "raids", "basis"]);
  assert.equal(parsed.recorded, 7);
  assert.deepEqual(parsed.totals, { absent: 1, excused: 1, late: 1, left_early: 1, no_show: 1, present: 1, reserve_unused: 1 });
  assert.deepEqual(parsed.raids, [
    { raid: 7, title: "Hyjal Summit", starts_at: "2026-12-06T01:00:00.000Z", status: "absent", minutes: 0 },
    { raid: 6, title: "Black Temple", starts_at: "2026-11-29T01:00:00.000Z", status: "excused", minutes: null },
    { raid: 5, title: "Tempest Keep", starts_at: "2026-11-22T01:00:00.000Z", status: "reserve_unused", minutes: null },
  ]);
  assert.equal(parsed.basis, BASIS);

  const all = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(await attendanceTool(world.d1, RAIDER).run("{}")));

  assert.deepEqual(all.raids.map(raid => [raid.raid, raid.title]), [
    [7, "Hyjal Summit"],
    [6, "Black Temple"],
    [5, "Tempest Keep"],
    [4, "Serpentshrine Cavern"],
    [3, "Tie Break Raid"],
    [2, "Onyx Karazhan"],
    [1, "Karazhan"],
  ]);

  const socialEmpty = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(await attendanceTool(world.d1, SOCIAL).run("{}")));

  assert.deepEqual(socialEmpty, { recorded: 0, totals: {}, raids: [], basis: BASIS });
});

test("control: departure between active check and attendance read discloses nothing", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addRaid(1, "2026-12-10T01:00:00.000Z", "Karazhan", "Onyx Karazhan");
  world.addAttendance(1, RAIDER, "present", 120);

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

  const raw = await attendanceTool(wrapped.db, RAIDER).run("{}");

  assert.equal(raw, JSON.stringify({ error: NOT_ACTIVE }));
  assert.equal(wrapped.memberChecks(), 1);
  assert.equal(wrapped.recordReads(), 1);
});

test("control: already departed and unknown callers execute zero attendance reads", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addRaid(1, "2026-12-10T01:00:00.000Z", "Karazhan");
  world.addAttendance(1, DEPARTED, "present", 120);

  for (const caller of [DEPARTED, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);
    const raw = await attendanceTool(wrapped.db, caller).run("{}");

    assert.equal(raw, JSON.stringify({ error: NOT_ACTIVE }), caller);
    assert.equal(wrapped.memberChecks(), 1, caller);
    assert.equal(wrapped.recordReads(), 0, caller);
  }
});

test("control: totals and recent subset come from one consistent attendance read", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addRaid(1, "2026-12-01T01:00:00.000Z", "Karazhan", "Raid One");
  world.addRaid(2, "2026-12-08T01:00:00.000Z", "Karazhan", "Raid Two");
  world.addRaid(3, "2026-12-15T01:00:00.000Z", "Karazhan", "Raid Three");
  world.addAttendance(1, RAIDER, "present", 120);
  world.addAttendance(2, RAIDER, "late", 90);

  const wrapped = wrapDb(world.d1, {
    onRecordAfter: count => {
      if (count === 1) world.addAttendance(3, RAIDER, "no_show", null);
    },
  });

  const parsed = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(await attendanceTool(wrapped.db, RAIDER).run('{"limit":2}')));

  assert.equal(wrapped.recordReads(), 1);
  assert.equal(parsed.recorded, 2);
  assert.deepEqual(parsed.totals, { late: 1, present: 1 });
  assert.deepEqual(parsed.raids.map(raid => raid.raid), [2, 1]);

  world.addRaid(4, "2026-12-22T01:00:00.000Z", "Karazhan", "Raid Four");

  const beforeRead = wrapDb(world.d1, {
    onRecordBefore: count => {
      if (count === 1) world.addAttendance(4, RAIDER, "excused", null);
    },
  });

  const afterInsert = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(await attendanceTool(beforeRead.db, RAIDER).run('{"limit":2}')));

  assert.equal(beforeRead.recordReads(), 1);
  assert.equal(afterInsert.recorded, 4);
  assert.deepEqual(afterInsert.totals, { excused: 1, late: 1, no_show: 1, present: 1 });
  assert.deepEqual(afterInsert.raids.map(raid => raid.raid), [4, 3]);
});

test("failures stay distinct from empty and denial, and LeaseLost returns 409", async t => {
  const world = seedWorld();
  t.after(world.close);
  const memberFault = new Error("synthetic member lookup outage");
  const memberWrapped = wrapDb(world.d1, { onMemberCheckBefore: () => { throw memberFault; } });

  await assert.rejects(attendanceTool(memberWrapped.db, RAIDER).run("{}"), error => error === memberFault);
  assert.equal(memberWrapped.recordReads(), 0);

  const readFault = new Error("synthetic attendance read outage");
  const readWrapped = wrapDb(world.d1, { onRecordBefore: () => { throw readFault; } });

  await assert.rejects(attendanceTool(readWrapped.db, RAIDER).run("{}"), error => error === readFault);
  assert.equal(readWrapped.recordReads(), 1);

  const stack = quietStack(9);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "attendance");
  await stack.hook(runId, channel, member, "attendance", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1000) + RUN_TOKEN_SECONDS });

  const invokeApi = async (db: D1Database, callId: string) => {
    const response = await runPrepared(db, prepareAgentTool(new Request("https://tools.test/agent-tools/read/my_attendance", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: "{}" }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  const empty = await invokeApi(stack.env.DB, "empty-1");

  assert.equal(empty.status, 200);
  assert.equal(empty.body.isError, false);
  assert.deepEqual(Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(empty.body.text)), { recorded: 0, totals: {}, raids: [], basis: BASIS });

  const failed = await invokeApi(wrapDb(stack.env.DB, { onRecordBefore: () => { throw new Error("D1_ERROR: secret_table_detail"); } }).db, "fail-1");

  assert.equal(failed.status, 200);
  assert.equal(failed.body.isError, true);
  assert.equal(failed.body.text.includes("secret_table_detail"), false);

  const closed = await invokeApi(wrapDb(stack.env.DB, { onRecordBefore: () => { throw new LeaseLost("closed"); } }).db, "lease-1");

  assert.equal(closed.status, 409);
  assert.equal(closed.body.isError, true);
});

test("catalog and chat definitions stay identical for member and officer audiences", async t => {
  const stack = quietStack(9);
  t.after(() => stack.close());
  const row = { message_id: "700000000000000200", channel_id: "700000000000000201", requester_id: fixtureId("member.m02"), request_text: "x", created_at: stack.now, reference_id: null };

  await checkMemberCatalog(stack, row, withSkillPointer(toolDefinition(myAttendanceContract)));
});

test("readMemberAttendance enforces active membership, bounds, and row validation in one query", async t => {
  const world = seedWorld();
  t.after(world.close);

  for (let id = 1; id <= 31; id += 1) {
    const day = String(id).padStart(2, "0");
    world.addRaid(id, `2026-10-${day}T01:00:00.000Z`, "Karazhan", `Raid ${id}`);
    world.addAttendance(id, RAIDER, id % 2 === 0 ? "late" : "present", id * 3);
  }

  world.addAttendance(1, DEPARTED, "present", 120);
  world.addSignup(1, SOCIAL, "in");
  const beforeSnapshot = JSON.stringify(world.database.prepare("SELECT * FROM attendance ORDER BY raid_id, member_id").all());

  const activeWrapped = wrapDb(world.d1);
  const capped = await runEffect(activeWrapped.db, readMemberAttendance({ member_id: RAIDER }, MAX_MEMBER_ATTENDANCE_LIMIT));

  assert.equal(activeWrapped.totalReads(), 1);
  assert.equal(capped.status, "ok");
  assert.equal(capped.raids.length, 30);
  assert.equal(capped.raids[0]?.raid, 31);
  assert.equal(capped.raids.at(-1)?.raid, 2);
  assert.deepEqual(capped.totals, [{ status: "late", n: 15 }, { status: "present", n: 16 }]);

  const defaultReply = Schema.decodeUnknownSync(attendanceReplySchema, strictFields)(JSON.parse(await attendanceTool(world.d1, RAIDER).run("{}")));

  assert.equal(defaultReply.recorded, 31);
  assert.equal(defaultReply.raids.length, 10);
  assert.equal(defaultReply.raids[0]?.raid, 31);
  assert.equal(defaultReply.raids.at(-1)?.raid, 22);

  const emptyWrapped = wrapDb(world.d1);

  assert.deepEqual(await runEffect(emptyWrapped.db, readMemberAttendance({ member_id: SOCIAL }, 10)), { status: "ok", raids: [], totals: [] });
  assert.equal(emptyWrapped.totalReads(), 1);

  for (const caller of [DEPARTED, UNKNOWN]) {
    const wrapped = wrapDb(world.d1);

    assert.deepEqual(await runEffect(wrapped.db, readMemberAttendance({ member_id: caller }, 10)), { status: "denied" }, caller);
    assert.equal(wrapped.totalReads(), 1, caller);
  }

  assert.equal(JSON.stringify(world.database.prepare("SELECT * FROM attendance ORDER BY raid_id, member_id").all()), beforeSnapshot);

  for (const memberId of ["", "   "]) {
    await assert.rejects(runEffect(world.d1, readMemberAttendance({ member_id: memberId }, 10)), /actor must be identified/u);
  }

  for (const limit of [0, -1, 1.5, MAX_MEMBER_ATTENDANCE_LIMIT + 1]) {
    await assert.rejects(runEffect(world.d1, readMemberAttendance({ member_id: RAIDER }, limit)), /limit/u);
  }

  const malformedCases: readonly (readonly object[])[] = [
    [{ authorized: 0, kind: null, raid: null, title: null, starts_at: null, status: null, minutes: null, n: null }],
    [
      { authorized: 1, kind: null, raid: null, title: null, starts_at: null, status: null, minutes: null, n: null },
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
    ],
    [{ authorized: 1, kind: null, raid: 1, title: null, starts_at: null, status: null, minutes: null, n: null }],
    [{ authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 0 }],
    [{ authorized: 1, kind: "total", raid: 1, title: null, starts_at: null, status: "present", minutes: null, n: 1 }],
    [
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
    ],
    [
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
      { authorized: 1, kind: "raid", raid: 1, title: null, starts_at: NOW, status: "present", minutes: 60, n: null },
    ],
    [
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
      { authorized: 1, kind: "raid", raid: 1, title: "Karazhan", starts_at: NOW, status: "present", minutes: -5, n: null },
    ],
    [
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 2 },
      { authorized: 1, kind: "raid", raid: 1, title: "Karazhan", starts_at: NOW, status: "present", minutes: 60, n: null },
      { authorized: 1, kind: "raid", raid: 1, title: "Karazhan", starts_at: NOW, status: "present", minutes: 60, n: null },
    ],
    [{ authorized: 1, kind: null, raid: null, title: null, starts_at: null, status: null, minutes: null, n: null, extra: true }],
    [{ authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 2 }],
    [
      { authorized: 1, kind: "total", raid: null, title: null, starts_at: null, status: "present", minutes: null, n: 1 },
      { authorized: 1, kind: "raid", raid: 1, title: "Karazhan", starts_at: NOW, status: "late", minutes: 30, n: null },
    ],
  ];

  for (const rows of malformedCases) {
    await assert.rejects(runEffect(fakeDbReturning(rows), readMemberAttendance({ member_id: RAIDER }, 10)), /unverified|incomplete|duplicate|inconsistent|missing/u);
  }
});

test("attendance totals and recent raids use member lookups as other histories grow", async t => {
  const world = seedWorld();
  t.after(world.close);
  world.addRaid(1, NOW);
  world.addAttendance(1, RAIDER, "present", 90);

  for (let id = 2; id <= 1001; id++) {
    world.addRaid(id, NOW);
    world.addAttendance(id, OTHER, "late", 60);
  }

  const wrapped = wrapDb(world.d1);

  const history = await runEffect(wrapped.db, readMemberAttendance({ member_id: RAIDER }, 10));

  assert.equal(wrapped.recordReads(), 1);
  assert.ok(history.status === "ok");
  assert.deepEqual(history.totals, [{ status: "present", n: 1 }]);
  assert.deepEqual(history.raids.map(row => row.raid), [1]);
});

test("direct capability, chat tool, and tool API match on loaded, empty, denied, and invalid input", async t => {
  const stack = quietStack(9);
  t.after(() => stack.close());
  const member = fixtureId("member.m08");
  const officer = fixtureId("member.m02");
  const channel = stack.sim.openDm(member);
  const runId = stack.sim.say(channel, member, "attendance");
  await stack.hook(runId, channel, member, "attendance", null, true);
  stack.database.prepare("UPDATE bot_runs SET state = 'running', lease_owner = 'test', lease_until = ? WHERE run_id = ?").run("2099-01-01T00:00:00.000Z", runId);
  const token = await signRunToken(RUN_TOKEN_SECRET, { v: 1, requester: member, guild: GUILD_ID, channel, dm: true, run: runId, exp: Math.floor(Date.parse(NOW) / 1000) + RUN_TOKEN_SECONDS });

  const callDirect = async (input: { readonly limit?: number }, db = stack.env.DB) => {
    const services = Context.make(LootCaller, {
      memberId: member,
      isActiveMember: Effect.promise(async () => await db.prepare("SELECT 1 AS ok FROM members WHERE id = ? AND left_at IS NULL").bind(member).first() !== null),
    }).pipe(Context.add(AttendanceBook, {
      read: limit => Effect.promise(() => runEffect(db, readMemberAttendance({ member_id: member }, limit))),
    }));

    const outcome = await run(myAttendance, input, services);

    return Result.isSuccess(outcome) ? outcome.success : outcome.failure;
  };

  const callApi = async (callId: string, args: string, family: "read" | "write" = "read", db = stack.env.DB) => {
    const response = await runPrepared(db, prepareAgentTool(new Request(`https://tools.test/agent-tools/${family}/my_attendance`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ callId, arguments: args }),
    }), { ...stack.env }, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), NOW));

    return { status: response.status, body: Schema.decodeUnknownSync(toolApiSchema, strictFields)(await response.json()) };
  };

  for (const limit of [0, 31, 1.5]) {
    const wrapped = wrapDb(stack.env.DB);
    const args = JSON.stringify({ limit });
    const direct = await callDirect({ limit }, wrapped.db);

    assert.ok(direct instanceof InvalidInput);
    assert.equal(direct.capability, "my_attendance");
    const chat = await attendanceTool(wrapped.db, member).run(args);

    assert.equal(chat, JSON.stringify({ error: "Give an optional limit from 1 to 30." }));
    assert.equal(wrapped.totalReads(), 0);
    const api = await callApi(`invalid-${limit}`, args, "read", wrapped.db);

    assert.equal(api.status, 200);
    assert.deepEqual(api.body, { text: chat, isError: false });
    assert.equal(wrapped.recordReads(), 0);
  }

  const writeRefusal = await callApi("write-1", "{}", "write");

  assert.equal(writeRefusal.status, 403);
  assert.equal(writeRefusal.body.isError, true);

  const checkParity = async (label: string, input: { readonly limit?: number }) => {
    const args = JSON.stringify(input);
    const direct = await callDirect(input);
    const chat = await attendanceTool(stack.env.DB, member).run(args);
    const api = await callApi(`parity-${label}`, args);

    assert.equal(api.status, 200, label);
    assert.equal(api.body.isError, false, label);
    assert.equal(chat, JSON.stringify(direct), `${label} chat`);
    assert.equal(api.body.text, JSON.stringify(direct), `${label} api`);
  };

  await checkParity("empty", {});

  stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, NULL, ?, ?, ?, ?)").run(1, member, "present", 120, officer, NOW);
  stack.database.prepare("INSERT INTO attendance (raid_id, member_id, character_id, status, minutes, recorded_by, recorded_at) VALUES (?, ?, NULL, ?, ?, ?, ?)").run(2, member, "late", 75, officer, NOW);

  await checkParity("loaded", {});
  await checkParity("subset", { limit: 1 });

  const deniedAtRead = await run(myAttendance, { limit: 10 }, Context.make(LootCaller, {
    memberId: member,
    isActiveMember: Effect.succeed(true),
  }).pipe(Context.add(AttendanceBook, {
    read: () => Effect.succeed({ status: "denied" }),
  })));

  assert.ok(Result.isFailure(deniedAtRead));
  assert.deepEqual(deniedAtRead.failure, { error: NOT_ACTIVE });

  stack.database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(NOW, member);
  await checkParity("denied", {});
});
