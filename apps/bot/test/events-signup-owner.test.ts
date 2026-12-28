import { deferred } from "./away-fixture.ts";
import { END, CHANNEL, dungeonInput, raidInput, makeStore, BOT, stubDiscordFetch, interceptSignupRun } from "./event-signup-fixture.ts";
import { eventObjectModule, type StubStorage } from "./event-object-fixture.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "@tiger/core/schema";
import { confirmInstallRequest, pollInstallRequest, startInstallRequest } from "../src/domain/addon-sync.ts";
import { readRaid } from "../src/domain/raid-commands.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { eventTools } from "../src/agent-events.ts";
import { signCommandId, type CommandComponentInput, type CommandInput } from "../src/command-context.ts";
import { decodeEventInput } from "../src/events-domain.ts";
import { loadEventActor, type EventActor, type EventMemberEnv } from "../src/events-access.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { handleEventApi, prepareEventComponent, runEventMaintenance, type EventAppEnv } from "../src/events.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run, type WithDb, runPrepared, runPure } from "./run-effect.ts";
import { applyEventSignup, changeRaidEventSignup } from "../src/events-runs.ts";
import { SIGNUP_OPERATION_NOT_FOUND_ERROR } from "../src/events-signup-owner.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { handleRaidCommand } from "../src/raid-commands.ts";
import { applyRaidSignup } from "../src/raid-event-signup.ts";
import { prepareNudgeComponent } from "../src/signup-reminders.ts";
import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const EVENT_ID = "abcdef0123456789";

const GUILD = "200000000000000001";

const OFFICER = "400000000000000009";

const MEMBER_A = "400000000000000001";

const MEMBER_B = "400000000000000002";

const ROLE_REQUIRED = "500000000000000007";

const NOW = "2026-11-02T18:00:00.000Z";

const SECRET = "synthetic-signup-owner-secret-over-32-chars";

const PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 34n) | (1n << 35n) | (1n << 38n));

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: { readonly DB: D1Database; readonly DISCORD_BOT_TOKEN?: string; readonly DISCORD_GUILD_ID?: string; readonly FORM_SECRET?: string; readonly PUBLIC_SITE_ORIGIN?: string }) => EventObjectStub & { alarm(): Promise<void> };

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

test("EventStore assigns monotonic decision sequence, blocks old replay after withdrawal at equal timestamp and after restart, and avoids duplicate promotion", () => {
  const { database, sql, store } = makeStore();

  database.exec("PRAGMA foreign_keys = ON");
  store.create(EVENT_ID, dungeonInput(), OFFICER, NOW);
  const opA = { id: "addon:cmd-tank-a", digest: "a".repeat(64) };
  const opB = { id: "addon:cmd-tank-b", digest: "b".repeat(64) };
  const opWithdrawA = { id: "addon:cmd-out-a", digest: "c".repeat(64) };

  const joinedA = store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opA });

  assert.ok("event" in joinedA && joinedA.receipt?.outcome === "applied");
  assert.equal(joinedA.replayed, false);
  assert.equal(joinedA.receipt.decisionSeq, 1);
  assert.equal(joinedA.receipt.after?.status, "confirmed");

  const joinedB = store.signup(MEMBER_B, "Bob", "tank", NOW, [], undefined, { operation: opB });

  assert.ok("event" in joinedB && joinedB.receipt?.outcome === "applied");
  assert.equal(joinedB.receipt.decisionSeq, 2);
  assert.equal(joinedB.receipt.after?.status, "waiting");

  const withdrewA = store.signup(MEMBER_A, "Alice", null, NOW, [], undefined, { operation: opWithdrawA });

  assert.ok("event" in withdrewA && withdrewA.receipt?.outcome === "applied");
  assert.equal(withdrewA.receipt.decisionSeq, 3);
  assert.equal(withdrewA.event.attendees.find(person => person.memberId === MEMBER_B)?.status, "confirmed");
  const versionBeforeReplay = withdrewA.event.version;

  const reopened = new EventStore(sql);
  const replayA = reopened.signup(MEMBER_A, "Alice", "tank", "2026-11-03T00:00:00.000Z", [], undefined, { operation: opA });

  assert.ok("event" in replayA && replayA.receipt?.outcome === "applied");
  assert.equal(replayA.replayed, true);
  assert.equal(replayA.receipt.decisionSeq, 1);
  assert.equal(replayA.receipt.after?.optionId, "tank");
  assert.equal(replayA.event.version, versionBeforeReplay);
  assert.deepEqual(replayA.event.attendees.map(person => [person.memberId, person.status]), [[MEMBER_B, "confirmed"]]);

  const unkeyed = reopened.signup(MEMBER_A, "Alice", "healer", NOW);

  assert.deepEqual(Object.keys(unkeyed), ["event"], "unkeyed call keeps exact legacy shape");
  assert.equal(database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], 4);

  const opSameRole = { id: "addon:cmd-healer-repeat", digest: "d".repeat(64) };
  const noop = reopened.signup(MEMBER_A, "Alice", "healer", NOW, [], undefined, { operation: opSameRole });

  assert.ok("event" in noop && noop.receipt?.outcome === "applied");
  assert.equal(noop.receipt.changed, false);
  assert.equal(noop.receipt.decisionSeq, 5);
  database.close();
});

test("EventStore rejects conflicting digests for the same member, isolates members, validates identities, and persists refusal receipts", () => {
  const { database, sql, store } = makeStore();

  const closed = decodeEventInput({
    ...dungeonInput(),
    kind: "general",
    options: [{ id: "tank", label: "Tank", capacity: 1, requiredRoleIds: [ROLE_REQUIRED] }],
    signupClosesAt: "2026-11-02T17:00:00.000Z",
  });

  store.create(EVENT_ID, closed, OFFICER, NOW);
  const bad = store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: " ", digest: "a" } });

  assert.deepEqual(bad, { error: "Invalid signup operation identity.", status: 400 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 0);

  const opClosed = { id: "addon:cmd-shared-id", digest: "1".repeat(64) };
  const refused = store.signup(MEMBER_A, "Alice", "tank", NOW, [ROLE_REQUIRED], undefined, { operation: opClosed });

  assert.ok("error" in refused && refused.status === 409 && refused.receipt?.outcome === "refused");
  assert.equal(refused.replayed, false);
  assert.equal(refused.receipt.decisionSeq, 1);

  const edited = store.edit({ ...closed, signupClosesAt: null }, 1, NOW);

  assert.ok("event" in edited);

  const replayedRefusal = new EventStore(sql).signup(MEMBER_A, "Alice", "tank", NOW, [ROLE_REQUIRED], undefined, { operation: opClosed });

  assert.ok("error" in replayedRefusal && replayedRefusal.status === 409 && replayedRefusal.replayed === true);
  assert.equal(replayedRefusal.receipt?.decisionSeq, 1);

  const conflict = store.signup(MEMBER_A, "Alice", "tank", NOW, [ROLE_REQUIRED], undefined, { operation: { id: "addon:cmd-shared-id", digest: "2".repeat(64) } });

  assert.deepEqual(conflict, { error: "This command id was used for another command.", status: 409, conflict: "key_conflict" });

  const otherMember = store.signup(MEMBER_B, "Bob", "tank", NOW, [ROLE_REQUIRED], undefined, { operation: opClosed });

  assert.ok("event" in otherMember && otherMember.replayed === false && otherMember.receipt?.decisionSeq === 2);

  const noRole = store.signup(MEMBER_A, "Alice", "tank", NOW, []);

  assert.deepEqual(noRole, { error: "Your Discord roles do not permit this signup option.", status: 403 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 2);
  database.close();
});

test("EventStore rolls back state, sequence, and raid markers atomically when receipt or marker persistence fails", () => {
  const { database, store } = makeStore();

  store.create(EVENT_ID, raidInput(), OFFICER, NOW);
  const before = store.read();

  database.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON event_signup_receipts BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
  assert.throws(
    () => store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-abort-1", digest: "a".repeat(64) }, updateRaidMarkers: true }),
    /receipt failure/u,
  );
  assert.deepEqual(store.read(), before);
  assert.equal(store.postRef(`chose:${MEMBER_A}`), null);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_sequence").get()?.["n"], 0);
  database.exec("DROP TRIGGER fail_receipt");

  database.exec("CREATE TRIGGER fail_marker BEFORE INSERT ON event_posts WHEN NEW.job_key LIKE 'chose:%' BEGIN SELECT RAISE(ABORT, 'marker failure'); END");
  assert.throws(
    () => store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-abort-2", digest: "b".repeat(64) }, updateRaidMarkers: true }),
    /marker failure/u,
  );
  assert.deepEqual(store.read(), before);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_sequence").get()?.["n"], 0);
  database.exec("DROP TRIGGER fail_marker");

  const committed = store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-abort-2", digest: "b".repeat(64) }, updateRaidMarkers: true });

  assert.ok("event" in committed && committed.receipt?.decisionSeq === 1);
  assert.equal(store.postRef(`chose:${MEMBER_A}`), "1");
  database.close();
});

test("EventStore opens pre-migration SQLite state cleanly, preserves legacy snapshot shape, purges receipts on finishRemoval, and enforces held and departure rules", () => {
  const database = new DatabaseSync(":memory:");
  const input = raidInput({ optional: false });
  const snapshot = { ...input, id: EVENT_ID, creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] };

  database.exec("CREATE TABLE event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)");
  database.exec("CREATE TABLE event_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('pending', 'complete')))");
  database.exec("CREATE TABLE event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)");
  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)").run(JSON.stringify(snapshot), JSON.stringify(input));

  const store = new EventStore(sqliteEventSql(database));

  assert.deepEqual(store.signup(MEMBER_A, "Alice", "tank", NOW), { error: "Signups are closed.", status: 409 }, "unposted counting raid stays held");
  store.applyCard(EVENT_ID, { type: "answered" });
  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-leg-1", digest: "e".repeat(64) } }));

  const departed = store.signup(MEMBER_A, "Alice", null, "2026-11-04T02:30:00.000Z", [], "departure");

  assert.ok("event" in departed && departed.event.attendees.length === 0, "departure still removes after cutoff");
  const rawSnapshot = Schema.decodeUnknownSync(Schema.Struct({ snapshot: Schema.String }))(database.prepare("SELECT snapshot FROM event_state WHERE id = 1").get()).snapshot;

  assert.equal("decisionSeq" in Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(rawSnapshot)), false);
  const cancelled = store.transition("cancelled", NOW);

  assert.ok("event" in cancelled);
  assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
  store.finishRemoval();
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_sequence").get()?.["n"], 0);
  assert.deepEqual(store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-leg-1", digest: "e".repeat(64) } }), { error: "This run was deleted or is being deleted.", status: 410 });
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 0);
  database.close();
});

test("EventObject skips duplicate markers and alarms on replay, handles replay across await and restart, and arms recovery when an alarm was lost", async () => {
  const EventObject = await loadEventObject();
  const { database: d1Db, d1 } = openMigratedDatabase();
  const objectDb = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(objectDb);
  const transactionSync = sql.transactionSync ?? assert.fail("sqliteEventSql must provide transactionSync");
  let alarm: number | null = null;
  let alarmCalls = 0;

  const storage: StubStorage = {
    sql,
    transactionSync,
    setAlarm: async at => { alarm = at; alarmCalls += 1; },
    getAlarm: async () => alarm,
    deleteAlarm: async () => { alarm = null; },
  };

  const enteredOptional = deferred();
  const resumeOptional = deferred();
  let holdNextOutRead = false;

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapStatement(query, stmt.bind(...values)),
    first: () => stmt.first(),
    run: () => stmt.run(),
    all: async () => {
      if (holdNextOutRead && query.includes("FROM raids r") && query.includes("s.state = 'out'")) {
        holdNextOutRead = false;
        enteredOptional.resolve();
        await resumeOptional.promise;
      }

      return stmt.all();
    },
  });

  const instrumentedDb: D1Database = {
    batch: statements => d1.batch(statements),
    prepare: query => wrapStatement(query, d1.prepare(query)),
  };

  let object = new EventObject({ storage }, { DB: instrumentedDb });

  assert.ok("event" in await object.create(EVENT_ID, raidInput(), OFFICER, NOW));
  const opSeed = { id: "addon:cmd-seed-1", digest: "0".repeat(64) };
  const opA = { id: "addon:cmd-race-a", digest: "1".repeat(64) };
  const opB = { id: "addon:cmd-race-b", digest: "2".repeat(64) };

  assert.ok("event" in await object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opSeed }));
  holdNextOutRead = true;
  const suspendedA = object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opA });

  await enteredOptional.promise;
  assert.ok("event" in await object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opA }));
  const withdrew = await object.signup(MEMBER_A, "Alice", null, NOW, [], undefined, { operation: opB });

  assert.ok("event" in withdrew);
  const alarmsBeforeReplay = alarmCalls;

  resumeOptional.resolve();
  const replayedInFlight = await suspendedA;

  assert.ok("event" in replayedInFlight && replayedInFlight.replayed === true);
  assert.equal(alarmCalls, alarmsBeforeReplay, "replay while an alarm is already pending must not call setAlarm again");
  assert.equal(new EventStore(sql).postRef(`chose:${MEMBER_A}`), `out:${NOW}`, "replay must not overwrite withdrawal marker");

  object = new EventObject({ storage }, { DB: instrumentedDb });
  const currentVersion = (await object.read())?.version ?? assert.fail("missing event");

  new EventStore(sql).delivered(currentVersion);
  alarm = null;
  const replayedDelivered = await object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opA });

  assert.ok("event" in replayedDelivered && replayedDelivered.replayed === true);
  assert.equal(alarmCalls, alarmsBeforeReplay, "replay of a delivered event must not re-arm");

  objectDb.prepare("UPDATE event_state SET delivered_version = 0 WHERE id = 1").run();
  const replayedLostAlarm = await object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opA });

  assert.ok("event" in replayedLostAlarm && replayedLostAlarm.replayed === true);
  assert.equal(alarmCalls, alarmsBeforeReplay + 1, "replay arms delivery once when no alarm is pending for an undelivered version");

  const conflictCalls = alarmCalls;
  const conflict = await object.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: { id: "addon:cmd-race-a", digest: "9".repeat(64) } });

  assert.ok("error" in conflict && conflict.conflict === "key_conflict");
  assert.equal(alarmCalls, conflictCalls, "conflict must not arm delivery");
  objectDb.close();
  d1Db.close();
});

test("events-runs skips duplicate withdrawal and raid sync writes on replay while preserving officer facts and selected character", async () => {
  const { database, d1 } = openMigratedDatabase();
  const { database: objectDb, store } = makeStore();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alice', 'raider', '[]', ?)").run(MEMBER_A, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Main', 'One', 'warrior', 'arms', 'melee', 1), (11, ?, 'Alt', 'Two', 'rogue', 'combat', 'melee', 0)").run(MEMBER_A, MEMBER_A);
  store.create(EVENT_ID, raidInput(), OFFICER, NOW);
  store.applyCard(EVENT_ID, { type: "answered" });

  const stub: EventObjectStub = {
    create: async (id, input, creatorId, now, seriesId) => store.create(id, input, creatorId, now, seriesId),
    read: async () => store.read(),
    signup: async (...args) => runStoreSignupWithProjection(store, d1, ...args),
    edit: async (...args) => store.edit(...args),
    transition: async (...args) => store.transition(...args),
    wake: async () => {},
  };

  const namespace: EventNamespace = { getByName: () => stub };
  const actor: EventActor = { memberId: MEMBER_A, displayName: "Alice", roles: [], canManage: false, canManageRosters: false, isOwner: false };
  const env: WithDb<EventMemberEnv> = { DB: d1, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD };

  const transport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

    if (path === `/guilds/${GUILD}/members/${MEMBER_A}`) return Response.json({ user: { id: MEMBER_A, username: "Alice" }, roles: [] });

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: OFFICER });

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: PERMISSIONS }]);

    if (path === `/guilds/${GUILD}/channels`) return Response.json([{ id: CHANNEL, guild_id: GUILD, name: "optional-raids", type: 0, permission_overwrites: [] }]);

    if (path === "/users/@me") return Response.json({ id: BOT });

    return new Response("{}", { status: 404 });
  };

  const initial = store.read() ?? assert.fail("missing raid");

  await run(d1, syncRaidRecord(initial, NOW));

  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;
  const raidRecord = await run(d1, readRaid(raidId)) ?? assert.fail("missing raid record");

  const opJoin = { id: "addon:cmd-raid-join", digest: "a".repeat(64) };
  const opWithdraw = { id: "addon:cmd-raid-out", digest: "b".repeat(64) };
  const opRejoin = { id: "cmd-raid-rejoin", source: "command" } as const;

  const signed = await run(env, applyRaidSignup({ ...env, EVENT_OBJECT: namespace }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBER_A, raidRecord, { id: 11, role: "melee" }, NOW));

  assert.deepEqual(signed, { kind: "outcome", outcome: "signed", replayed: false, placement: "confirmed" });
  assert.equal(database.prepare("SELECT character_id FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["character_id"], 11, "selected character is preserved");

  const withJoin = store.read() ?? assert.fail("missing raid");
  const withdrew = await applyEventSignup(env, stub, actor, withJoin, null, NOW, "addon", opWithdraw);

  assert.ok("event" in withdrew && withdrew.released === true && withdrew.replayed === false);
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["source"], "addon");
  database.prepare("DELETE FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER_A);

  const rejoined = await run(env, applyRaidSignup({ ...env, EVENT_OBJECT: namespace }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBER_A, raidRecord, { id: 11, role: "melee" }, NOW, { kind: "interaction", interaction: opRejoin }));

  assert.deepEqual(rejoined, { kind: "outcome", outcome: "signed", replayed: false, placement: "confirmed" });
  database.prepare("UPDATE signups SET state = 'late', updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER_A);

  const replayWithdraw = await applyEventSignup(env, stub, actor, withJoin, null, NOW, "addon", opWithdraw);

  assert.ok("event" in replayWithdraw && replayWithdraw.replayed === true);
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["state"], "late", "replayed withdrawal must not overwrite a newer signup or officer late state");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["n"], 0, "replayed withdrawal must not rewrite withdrawal evidence");

  const replayJoin = await run(env, applyRaidSignup({ ...env, EVENT_OBJECT: namespace }, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBER_A, raidRecord, { id: 11, role: "melee" }, NOW, { kind: "interaction", interaction: opRejoin }));

  assert.deepEqual(replayJoin, { kind: "outcome", outcome: "signed", replayed: true, placement: "confirmed" });
  assert.equal(database.prepare("SELECT state, character_id FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["character_id"], 11);

  assert.ok("event" in await applyEventSignup(env, stub, actor, store.read() ?? assert.fail("missing raid"), "tank", NOW, undefined, opJoin));
  objectDb.close();
  database.close();
});

test("EventStore rolls back state, sequence, markers, and receipts when obligation persistence fails, keeps strict receipt payload, and supports read-only replayOnly lookup", () => {
  const { database, store } = makeStore();

  store.create(EVENT_ID, raidInput(), OFFICER, NOW);
  store.applyCard(EVENT_ID, { type: "answered" });
  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: { id: "addon:cmd-ob-seed", digest: "0".repeat(64) }, updateRaidMarkers: true }));
  const before = store.read();
  const seqBefore = database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];

  database.exec("CREATE TRIGGER fail_obligation BEFORE INSERT ON event_signup_obligations BEGIN SELECT RAISE(ABORT, 'obligation failure'); END");
  assert.throws(
    () => store.signup(MEMBER_A, "Alice", null, NOW, [], undefined, { operation: { id: "addon:cmd-ob-fail", digest: "1".repeat(64) }, source: "addon", updateRaidMarkers: true }),
    /obligation failure/u,
  );
  assert.deepEqual(store.read(), before);
  assert.equal(store.postRef(`chose:${MEMBER_A}`), "1");
  assert.equal(database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_obligations").get()?.["n"], 0);
  database.exec("DROP TRIGGER fail_obligation");

  const missing = store.signup(MEMBER_A, "Alice", "", NOW, [], undefined, { operation: { id: "addon:cmd-none", digest: "2".repeat(64) }, replayOnly: true });

  assert.deepEqual(missing, { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false });
  assert.equal(database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore, "replayOnly miss must not advance sequence");
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], 1, "replayOnly miss must not insert a receipt");

  const found = store.signup(MEMBER_A, "Alice", "", NOW, [], undefined, { operation: { id: "addon:cmd-ob-seed", digest: "0".repeat(64) }, replayOnly: true });

  assert.ok("event" in found && found.replayed === true && found.receipt?.outcome === "applied" && found.receipt.after?.optionId === "tank");
  const conflict = store.signup(MEMBER_A, "Alice", "", NOW, [], undefined, { operation: { id: "addon:cmd-ob-seed", digest: "3".repeat(64) }, replayOnly: true });

  assert.ok("error" in conflict && conflict.conflict === "key_conflict");
  const other = store.signup(MEMBER_B, "Bob", "", NOW, [], undefined, { operation: { id: "addon:cmd-ob-seed", digest: "0".repeat(64) }, replayOnly: true });

  assert.deepEqual(other, { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false });

  const withdrew = store.signup(MEMBER_A, "Alice", null, NOW, [], undefined, { operation: { id: "addon:cmd-ob-ok", digest: "4".repeat(64) }, source: "addon", updateRaidMarkers: true });

  assert.ok("event" in withdrew && withdrew.withdrawalOutcome === "released");
  assert.equal(store.hasPendingSignupObligations(), true);

  const rawPayload = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.String }))(database.prepare("SELECT payload FROM event_signup_receipts WHERE operation_id = 'addon:cmd-ob-ok'").get()).payload;

  assert.deepEqual(
    Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(rawPayload))).sort(),
    ["after", "optionLabel", "previous", "unofficial"],
    "receipt JSON payload must keep exact fc03a248 keys for rollback compatibility",
  );

  const cancelled = store.transition("cancelled", NOW);

  assert.ok("event" in cancelled);
  assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
  assert.deepEqual(
    store.signup(MEMBER_A, "Alice", "", NOW, [], undefined, { operation: { id: "addon:cmd-ob-seed", digest: "0".repeat(64) }, replayOnly: true }),
    { error: "This run was deleted or is being deleted.", status: 410 },
  );
  store.finishRemoval();
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_obligations").get()?.["n"], 0);
  assert.equal(database.prepare("SELECT COUNT(*) AS n FROM event_signup_member_seq").get()?.["n"], 0);
  database.close();
});

test("EventObject recovers a D1-only withdrawal and source after crash and restart without command ID, fences equal-timestamp rejoin, and preserves officer state", async t => {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const objectDb = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(objectDb);
  const transactionSync = sql.transactionSync ?? assert.fail("sqliteEventSql must provide transactionSync");
  const originalFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    objectDb.close();
    database.close();
  });

  globalThis.fetch = stubDiscordFetch();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alice', 'raider', '[]', ?)").run(MEMBER_A, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Bob', 'raider', '[]', ?)").run(MEMBER_B, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Main', 'One', 'warrior', 'arms', 'melee', 1)").run(MEMBER_A);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (20, ?, 'Main', 'Two', 'priest', 'holy', 'healer', 1)").run(MEMBER_B);

  let alarm: number | null = null;
  let failDue = false;
  let loseAlarm = false;
  let failSignupWrite = false;
  let failEvidenceBeforeWrite = false;
  let failEvidenceAfterWrite = false;
  let signupUpdates = 0;
  let evidenceWrites = 0;

  const wrapStatement = (query: string, statement: D1PreparedStatement) => interceptSignupRun(statement, async stmt => {
    if (failDue && query.includes("event_index") && query.includes("work_due_at")) throw new Error("cannot register recovery");

    if (query.includes("UPDATE signups") && query.includes("SET state = 'out'")) {
      if (failSignupWrite) {
        failSignupWrite = false;
        throw new Error("simulated crash before D1 withdrawal write");
      }

      signupUpdates += 1;
    }

    if (query.includes("INSERT INTO raid_withdrawals")) {
      if (failEvidenceBeforeWrite) {
        failEvidenceBeforeWrite = false;
        throw new Error("simulated crash before D1 evidence write");
      }

      evidenceWrites += 1;
      const outcome = await stmt.run();

      if (failEvidenceAfterWrite) {
        failEvidenceAfterWrite = false;
        throw new Error("simulated crash after D1 evidence write");
      }

      return outcome;
    }

    return stmt.run();
  });

  const instrumentedDb: D1Database = {
    prepare: query => wrapStatement(query, d1.prepare(query)),
  };

  const storage: StubStorage = {
    sql,
    transactionSync,
    setAlarm: async at => {
      if (loseAlarm) throw new Error("stopped before alarm persistence");
      alarm = at;
    },
    getAlarm: async () => alarm,
    deleteAlarm: async () => { alarm = null; },
  };

  const objectEnv = { DB: instrumentedDb, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" };
  let object = new EventObject({ storage }, objectEnv);
  const created = await object.create(EVENT_ID, raidInput(), OFFICER, NOW);

  assert.ok("event" in created);
  new EventStore(sql).savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL}:900000000000000001`);
  new EventStore(sql).applyCard(EVENT_ID, { type: "answered" });
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 10, 'in', ?)").run(raidId, MEMBER_A, NOW);
  database.prepare("UPDATE event_index SET work_due_at = NULL WHERE id = ?").run(EVENT_ID);

  const actor: EventActor = { memberId: MEMBER_A, displayName: "Alice", roles: [], canManage: false, canManageRosters: false, isOwner: false };
  const env: WithDb<EventMemberEnv> = { DB: instrumentedDb, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD };
  const opWithdraw = { id: "addon:cmd-d1-crash-1", digest: "f".repeat(64) };
  const current = await object.read() ?? assert.fail("missing raid");

  alarm = null;
  failDue = true;
  await assert.rejects(() => applyEventSignup(env, object, actor, current, null, NOW, "addon", opWithdraw), /cannot register recovery/u);
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false);
  assert.equal(new EventStore(sql).peekSignupReplay(MEMBER_A, opWithdraw), null);
  failDue = false;
  loseAlarm = true;
  await assert.rejects(() => applyEventSignup(env, object, actor, current, null, NOW, "addon", opWithdraw), /stopped before alarm persistence/u);
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true);
  assert.equal(alarm, null);
  loseAlarm = false;

  const dueAfterCrash = Schema.decodeUnknownSync(Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) }))(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)).work_due_at;

  assert.notEqual(dueAfterCrash, null, "scheduled recovery must be able to discover the pending withdrawal");
  assert.ok(dueAfterCrash !== null && dueAfterCrash <= Date.parse(NOW), "work_due_at must be due at or before the decision time");

  alarm = null;
  object = new EventObject({ storage }, objectEnv);
  failSignupWrite = true;

  const maintenance = () => run(instrumentedDb, runEventMaintenance({
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "secret",
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    ASSETS: { fetch: async () => new Response("ok") },
    EVENT_OBJECT: { getByName: () => object },
  }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  await maintenance();
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true);
  assert.equal(signupUpdates, 0);
  failEvidenceBeforeWrite = true;
  await maintenance();
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["state"], "out");
  assert.equal(signupUpdates, 1);
  assert.equal(evidenceWrites, 0);
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true, "obligation must stay pending when evidence write fails transiently");
  assert.notEqual(alarm, null, "alarm must remain armed after failed recovery pass");

  object = new EventObject({ storage }, objectEnv);
  failEvidenceAfterWrite = true;
  await assert.rejects(() => object.alarm(), /simulated crash after D1 evidence write/u);
  assert.equal(signupUpdates, 1, "already-applied signups row must not be updated again");
  assert.equal(evidenceWrites, 1, "evidence write must run once");
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["source"], "addon");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true, "obligation stays pending when crash happens after D1 write");

  object = new EventObject({ storage }, objectEnv);
  const rejoined = await applyEventSignup(env, object, actor, current, "dps", NOW, "addon", { id: "addon:cmd-rejoin-eq", digest: "9".repeat(64) });

  assert.ok("event" in rejoined && rejoined.replayed === false);
  await run(d1, syncRaidRecord(rejoined.event, NOW, undefined, { decisionSeq: id => (id === MEMBER_A ? rejoined.receipt?.decisionSeq ?? null : null) }));
  database.prepare("UPDATE signups SET state = 'late', updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER_A);

  const replayed = await applyEventSignup(env, object, actor, current, null, NOW, "addon", opWithdraw);

  assert.ok("event" in replayed && replayed.replayed === true && replayed.released === true, "replayed D1-only withdrawal must preserve original released outcome");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["state"], "late", "equal-timestamp rejoin and officer late state must remain fenced");
  assert.equal(evidenceWrites, 1, "restart and replay after D1 write must not duplicate withdrawal evidence");
  assert.equal(signupUpdates, 1, "superseded withdrawal must not write signups again");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false, "obligation must be discharged");

  const actorB: EventActor = { memberId: MEMBER_B, displayName: "Bob", roles: [], canManage: false, canManageRosters: false, isOwner: false };
  const joinedB = await applyEventSignup(env, object, actorB, rejoined.event, "healer", NOW, "addon", { id: "addon:cmd-b-join", digest: "7".repeat(64) });

  assert.ok("event" in joinedB);
  await run(d1, syncRaidRecord(joinedB.event, NOW, undefined, { decisionSeq: id => new EventStore(sql).memberDecisionSeq(id) }));
  failSignupWrite = true;
  const leftB = await applyEventSignup(env, object, actorB, joinedB.event, null, NOW, "addon", { id: "addon:cmd-b-out", digest: "8".repeat(64) });

  assert.ok("event" in leftB && leftB.released === true, "removing an event seat is already released even if D1 is temporarily down");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true);
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["state"], "in");

  object = new EventObject({ storage }, objectEnv);
  await object.wake();
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["state"], "out");
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["source"], "addon");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false);

  const joinedAgain = await applyEventSignup(env, object, actor, await object.read() ?? assert.fail("missing raid"), "dps", NOW, "addon", { id: "addon:cmd-a-2", digest: "5".repeat(64) });

  assert.ok("event" in joinedAgain);
  failSignupWrite = true;
  const leftAgain = await applyEventSignup(env, object, actor, joinedAgain.event, null, NOW, "addon", { id: "addon:cmd-a-out-2", digest: "6".repeat(64) });

  assert.ok("event" in leftAgain && leftAgain.released === true);
  database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER_A);
  const originalNow = Date.now;

  Date.now = () => Date.parse(END) + 60_000;

  try {
    failSignupWrite = true;
    alarm = null;
    await assert.rejects(() => object.wake(), /simulated crash before D1 withdrawal write/u);
    assert.notEqual(alarm, null, "alarm stays set when pending obligation fails past endsAt");
    assert.notEqual(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], null, "work_due_at stays set while pending past endsAt");
  } finally {
    Date.now = originalNow;
  }

  await object.wake();
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false);
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_A)?.["state"], "out");
});

test("EventObject replayOnly keeps hits, misses, and conflicts read-only with pending obligations while preserving maintenance and normal replay recovery", async t => {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const objectDb = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(objectDb);
  const baseTransactionSync = sql.transactionSync ?? assert.fail("sqliteEventSql must provide transactionSync");
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    objectDb.close();
    database.close();
  });

  globalThis.fetch = stubDiscordFetch(() => { fetchCalls += 1; });

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alice', 'raider', '[]', ?)").run(MEMBER_A, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Bob', 'raider', '[]', ?)").run(MEMBER_B, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Main', 'One', 'warrior', 'arms', 'melee', 1)").run(MEMBER_A);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (20, ?, 'Main', 'Two', 'priest', 'holy', 'healer', 1)").run(MEMBER_B);

  let alarm: number | null = null;
  let alarmCalls = 0;
  let getAlarmCalls = 0;
  let d1Calls = 0;
  let sqlWrites = 0;
  let failSignupWrite = false;

  const trackedSql: EventSql = {
    exec: (query, ...bindings) => {
      if (!query.trimStart().startsWith("SELECT")) sqlWrites += 1;

      return sql.exec(query, ...bindings);
    },
    transactionSync: closure => {
      sqlWrites += 1;

      return baseTransactionSync(closure);
    },
  };

  const wrapStatement = (query: string, statement: D1PreparedStatement) => interceptSignupRun(statement, async stmt => {
    if (failSignupWrite && query.includes("UPDATE signups") && query.includes("SET state = 'out'")) {
      throw new Error("simulated transient D1 withdrawal failure");
    }

    return stmt.run();
  });

  const instrumentedDb: D1Database = {
    batch: statements => {
      d1Calls += 1;

      return d1.batch(statements);
    },
    prepare: query => {
      d1Calls += 1;

      return wrapStatement(query, d1.prepare(query));
    },
  };

  const storage: StubStorage = {
    sql: trackedSql,
    transactionSync: closure => {
      sqlWrites += 1;

      return baseTransactionSync(closure);
    },
    setAlarm: async at => {
      alarm = at;
      alarmCalls += 1;
    },
    getAlarm: async () => {
      getAlarmCalls += 1;

      return alarm;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };

  const objectEnv = { DB: instrumentedDb, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" };
  const object = new EventObject({ storage }, objectEnv);
  const created = await object.create(EVENT_ID, raidInput(), OFFICER, NOW, undefined, true);

  assert.ok("event" in created && created.event.organizerName === null);
  new EventStore(sql).savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL}:900000000000000001`);
  new EventStore(sql).applyCard(EVENT_ID, { type: "answered" });
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  const opJoinA = { id: "addon:cmd-ro-join-a", digest: "1".repeat(64) };
  const opWithdrawB = { id: "addon:cmd-ro-out-b", digest: "2".repeat(64) };
  const joinedA = await object.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { operation: opJoinA });

  assert.ok("event" in joinedA && joinedA.replayed === false && joinedA.event.organizerName === null);
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 20, 'in', ?)").run(raidId, MEMBER_B, NOW);
  failSignupWrite = true;
  const withdrewB = await object.signup(MEMBER_B, "Bob", null, NOW, [], undefined, { operation: opWithdrawB, source: "addon" });

  assert.ok("event" in withdrewB && withdrewB.withdrawalOutcome === "pending");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true, "unrelated withdrawal must stay pending after transient D1 failure");
  assert.equal(new EventStore(sql).read()?.organizerName, undefined, "stored quiet snapshot omits organizerName until withOrganizer runs");

  const dueBefore = Schema.decodeUnknownSync(Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) }))(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)).work_due_at;

  assert.ok(dueBefore !== null && dueBefore <= Date.parse(NOW), "pending withdrawal must leave event due for maintenance");
  const ownerReceiptsBefore = objectDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"];
  const seqBefore = objectDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  const earlierNow = "2026-11-02T17:00:00.000Z";

  const resetCounters = () => {
    alarm = null;
    alarmCalls = 0;
    getAlarmCalls = 0;
    d1Calls = 0;
    sqlWrites = 0;
    fetchCalls = 0;
  };

  const assertReadOnly = (label: string) => {
    assert.equal(alarm, null, `${label} must not arm an alarm`);
    assert.equal(alarmCalls, 0, `${label} must not call setAlarm`);
    assert.equal(getAlarmCalls, 0, `${label} must not inspect alarm state`);
    assert.equal(d1Calls, 0, `${label} must not touch D1`);
    assert.equal(sqlWrites, 0, `${label} must not write SQLite or open a transaction`);
    assert.equal(fetchCalls, 0, `${label} must not call fetch`);
    assert.equal(new EventStore(sql).hasPendingSignupObligations(), true, `${label} must leave unrelated pending obligation untouched`);
    assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["state"], "in", `${label} must not drain D1 signup state`);
    assert.equal(database.prepare("SELECT COUNT(*) AS n FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["n"], 0, `${label} must not write withdrawal evidence`);
    assert.equal(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], dueBefore, `${label} must leave work_due_at unchanged`);
    assert.equal(objectDb.prepare("SELECT COUNT(*) AS n FROM event_signup_receipts").get()?.["n"], ownerReceiptsBefore, `${label} must not insert a receipt`);
    assert.equal(objectDb.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore, `${label} must not advance decision sequence`);
  };

  failSignupWrite = false;
  resetCounters();
  const hitA = await object.signup(MEMBER_A, "Alice", "", earlierNow, [], undefined, { operation: opJoinA, replayOnly: true });

  assert.ok("event" in hitA && hitA.replayed === true && hitA.receipt?.outcome === "applied" && hitA.receipt.after?.optionId === "tank");
  assert.equal(hitA.event.organizerName, null, "replayOnly hit must apply withOrganizer");
  assert.equal("withdrawalOutcome" in hitA, false, "non-withdrawal replayOnly hit must omit withdrawalOutcome");
  assertReadOnly("replayOnly hit");

  resetCounters();
  const hitPendingB = await object.signup(MEMBER_B, "Bob", "", earlierNow, [], undefined, { operation: opWithdrawB, replayOnly: true });

  assert.ok("event" in hitPendingB && hitPendingB.replayed === true && hitPendingB.withdrawalOutcome === "pending" && hitPendingB.receipt?.outcome === "applied" && hitPendingB.receipt.withdrawalOutcome === "pending");
  assert.equal(hitPendingB.event.organizerName, null, "pending withdrawal replayOnly hit must apply withOrganizer");
  assertReadOnly("replayOnly pending hit");

  resetCounters();
  const miss = await object.signup(MEMBER_A, "Alice", "", earlierNow, [], undefined, { operation: { id: "addon:cmd-ro-missing", digest: "3".repeat(64) }, replayOnly: true });

  assert.deepEqual(miss, { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false });
  assertReadOnly("replayOnly miss");

  resetCounters();
  const conflict = await object.signup(MEMBER_A, "Alice", "", earlierNow, [], undefined, { operation: { id: opJoinA.id, digest: "4".repeat(64) }, replayOnly: true });

  assert.deepEqual(conflict, { error: "This command id was used for another command.", status: 409, conflict: "key_conflict" });
  assertReadOnly("replayOnly conflict");

  await run(instrumentedDb, runEventMaintenance({
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "secret",
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    ASSETS: { fetch: async () => new Response("ok") },
    EVENT_OBJECT: { getByName: () => object },
  }, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));

  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false, "subsequent maintenance must drain the pending obligation");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["state"], "out");
  assert.equal(database.prepare("SELECT source FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["source"], "addon");

  resetCounters();
  const hitAfterMaintenance = await object.signup(MEMBER_B, "Bob", "", earlierNow, [], undefined, { operation: opWithdrawB, replayOnly: true });

  assert.ok("event" in hitAfterMaintenance && hitAfterMaintenance.replayed === true && hitAfterMaintenance.withdrawalOutcome === "released");
  assert.equal(alarmCalls, 0);
  assert.equal(d1Calls, 0);
  assert.equal(sqlWrites, 0);

  database.prepare("UPDATE signups SET state = 'in', updated_at = ? WHERE raid_id = ? AND member_id = ?").run(NOW, raidId, MEMBER_B);
  failSignupWrite = true;
  const withdrewB2 = await object.signup(MEMBER_B, "Bob", null, NOW, [], undefined, { operation: { id: "addon:cmd-ro-out-b-2", digest: "5".repeat(64) }, source: "addon" });

  assert.ok("event" in withdrewB2 && withdrewB2.withdrawalOutcome === "pending");
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), true);

  failSignupWrite = false;
  resetCounters();
  const normalReplay = await object.signup(MEMBER_A, "Alice", "tank", earlierNow, [], undefined, { operation: opJoinA });

  assert.ok("event" in normalReplay && normalReplay.replayed === true && normalReplay.event.organizerName === null);
  assert.equal(alarmCalls, 1, "normal replay must still arm a lost alarm when an obligation is pending");
  assert.notEqual(alarm, null);
  assert.equal(new EventStore(sql).hasPendingSignupObligations(), false, "normal replay must still drain pending obligations");
  assert.equal(database.prepare("SELECT state FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, MEMBER_B)?.["state"], "out");
  assert.equal(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], Date.parse(earlierNow), "normal replay must still update work_due_at when an obligation is pending");
});

const AFTER_TAKEOVER = "2026-11-02T18:05:00.000Z";

const AFTER_WITHDRAW = "2026-11-02T18:10:00.000Z";

const raidSignupRowSchema = Schema.Struct({
  state: Schema.String,
  event_place: Schema.NullOr(Schema.String),
  event_decision_seq: Schema.NullOr(positiveInt),
});

const evidenceRowSchema = Schema.Struct({
  member_id: Schema.String,
  updated_at: Schema.String,
  source: Schema.String,
});

function pauseFirstStatementRun(db: D1Database, matchSql: (query: string) => boolean) {
  const paused = deferred();
  const release = deferred();
  let hooked = false;

  const wrapStatement = (statement: D1PreparedStatement) => interceptSignupRun(statement, async stmt => {
    paused.resolve();
    await release.promise;

    return stmt.run();
  });

  const wrapped: D1Database = {
    prepare: query => {
      const stmt = db.prepare(query);

      if (!hooked && matchSql(query)) {
        hooked = true;

        return wrapStatement(stmt);
      }

      return stmt;
    },
  };

  return { db: wrapped, paused: paused.promise, release: release.resolve };
}

type ReplayRoute = "installer" | "website" | "activity" | "card" | "chat-event" | "chat-raid" | "command" | "reminder";

type SignupHook = (
  args: Parameters<EventObjectStub["signup"]>,
  run: () => ReturnType<EventObjectStub["signup"]>,
) => ReturnType<EventObjectStub["signup"]>;

async function createReplayRouteHarness(options: { readonly optional?: boolean } = {}) {
  const EventObject = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();
  const objectDb = new DatabaseSync(":memory:");
  const sql = sqliteEventSql(objectDb);
  const transactionSync = sql.transactionSync ?? assert.fail("sqliteEventSql must provide transactionSync");

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer One', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Alpha', 'raider', '[]', ?)").run(MEMBER_A, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Beta', 'raider', '[]', ?)").run(MEMBER_B, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Iron', 'Guard', 'warrior', 'protection', 'tank', 1)").run(MEMBER_A);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (11, ?, 'Blade', 'Runner', 'rogue', 'combat', 'melee', 0)").run(MEMBER_A);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (20, ?, 'Shield', 'Beta', 'warrior', 'protection', 'tank', 1)").run(MEMBER_B);

  let alarm: number | null = null;
  let instance: (EventObjectStub & { alarm(): Promise<void> }) | undefined;
  let signupHook: SignupHook | undefined;

  const openInstance = (db: D1Database = d1) => {
    if (db === d1 && instance !== undefined) return instance;

    const created = new EventObject({
      storage: {
        sql,
        transactionSync,
        setAlarm: async at => { alarm = at; },
        getAlarm: async () => alarm,
        deleteAlarm: async () => { alarm = null; },
      },
    }, { DB: db, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" });

    if (db === d1) instance = created;

    return created;
  };

  const namespace: EventNamespace = {
    getByName: () => {
      const stub = openInstance();

      return {
        create: (...args) => stub.create(...args),
        read: (...args) => stub.read(...args),
        signup: (...args) => (signupHook === undefined ? stub.signup(...args) : signupHook(args, () => stub.signup(...args))),
        edit: (...args) => stub.edit(...args),
        transition: (...args) => stub.transition(...args),
        wake: () => stub.wake(),
      };
    },
  };

  const transport: typeof fetch = async target => {
    const path = new URL(target instanceof Request ? target.url : String(target)).pathname.replace(/^\/api\/v10/u, "");

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: OFFICER });

    if (path.startsWith(`/guilds/${GUILD}/members/`)) {
      const id = path.split("/").pop() ?? "";

      return Response.json({ user: { id, username: `member_${id}` }, roles: [], nick: null });
    }

    if (path === `/guilds/${GUILD}/roles`) return Response.json([{ id: GUILD, permissions: PERMISSIONS }]);

    if (path === `/guilds/${GUILD}/channels`) return Response.json([{ id: CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] }]);

    if (path === "/users/@me") return Response.json({ id: BOT });

    return new Response("{}", { status: 404 });
  };

  const env: WithDb<EventAppEnv & { readonly DISCORD_RAID_CHANNEL_ID: string; readonly JOBS: { send(): Promise<void> } }> = {
    DB: d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "secret",
    DISCORD_RAID_CHANNEL_ID: CHANNEL,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    ASSETS: { fetch: async () => new Response("ok") },
    EVENT_OBJECT: namespace,
    JOBS: { async send() {} },
  };

  const seeded = await openInstance().create(EVENT_ID, raidInput({ optional: options.optional ?? true }), OFFICER, NOW);

  assert.ok("event" in seeded);
  new EventStore(sql).savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL}:900000000000000001`);
  new EventStore(sql).applyCard(EVENT_ID, { type: "answered" });
  const current = await openInstance().read() ?? assert.fail("missing seeded raid event");

  await run(d1, syncRaidRecord(current, NOW));
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: positiveInt }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  const actorA = await run(env, loadEventActor(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBER_A));
  const actorB = await run(env, loadEventActor(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), MEMBER_B));

  assert.ok(!(actorA instanceof Response) && !(actorB instanceof Response));

  const install = await run(d1, startInstallRequest("Synth PC", NOW));

  assert.equal(await run(d1, confirmInstallRequest(install.requestId, MEMBER_A, NOW)), "ok");
  const polled = await run(d1, pollInstallRequest(install.requestId, install.pollSecret, NOW));

  assert.equal(polled.status, "ready");
  let address = 1;

  const web = (actor: EventActor, surface: "website" | "activity", optionId: string | null, key: string, now: string) => run(env, handleEventApi(
    new Request(`https://tiger.test/events/api/events/${EVENT_ID}/signup`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ optionId }),
    }),
    env,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    now,
    { actor, csrfToken: "csrf", surface },
  ));

  const card = async (actorId: string, id: string, action: "s" | "w", reference: string, now: string) => {
    const input: CommandComponentInput = {
      id,
      type: 3,
      actorId,
      token: "synthetic",
      channelId: CHANNEL,
      customId: await signCommandId("event", action, reference, SECRET),
      values: new Map(),
      selectedValues: [],
      messageId: null,
    };

    return runPrepared(env, prepareEventComponent(input, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now));
  };

  const addon = (body: Readonly<Record<string, string>>, now: string) => run(env, handleCalendarRequest(
    new Request("https://tiger.test/api/addon/calendar/action", {
      method: "POST",
      headers: {
        authorization: `Bearer ${polled.update_key}`,
        "content-type": "application/json",
        "CF-Connecting-IP": `198.51.100.${++address}`,
      },
      body: JSON.stringify(body),
    }),
    env,
    now,
    withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
  ));

  const chat = async (args: Readonly<Record<string, string | number | boolean>>, callId: string, now: string) => {
    const tool = (effectTools(env, eventTools(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), { requester: MEMBER_A, now, requestId: "req-replay-matrix", channelId: CHANNEL })))
      .find(item => item.definition.function.name === "join_run") ?? assert.fail("missing join_run tool");

    return runPure(tool.run(JSON.stringify(args), { id: callId }));
  };

  const command = (actorId: string, path: readonly string[], id: string, values: Readonly<Record<string, string>>, now: string, db: D1Database = d1) => {
    const input: CommandInput = {
      id,
      actorId,
      token: "synthetic",
      channelId: CHANNEL,
      guildId: GUILD,
      name: "signup",
      path,
      values: new Map(Object.entries(values)),
      users: {},
    };

    return run(db, handleRaidCommand(input, { env: { ...env }, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now }));
  };

  const reminder = async (action: "in" | "out", id: string, now: string) => {
    const dmChannel = `8${MEMBER_A.slice(1)}`;
    const dmMessage = `9${String(raidId).padStart(17, "0")}`;

    database.prepare(`
      INSERT OR IGNORE INTO signup_nudges (raid_id, member_id, state, attempts, dm_channel_id, result_ref, claim_generation, claimed_at, created_at, updated_at)
      VALUES (?, ?, 'sent', 1, ?, ?, 1, ?, ?, ?)
    `).run(raidId, MEMBER_A, dmChannel, `${dmChannel}:${dmMessage}`, now, now, now);

    const input: CommandComponentInput = {
      id,
      type: 3,
      actorId: MEMBER_A,
      token: "synthetic",
      channelId: dmChannel,
      customId: await signCommandId("nudge", action, String(raidId), SECRET),
      values: new Map(),
      selectedValues: [],
      messageId: dmMessage,
    };

    return runPrepared(env, prepareNudgeComponent(input, { env, transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now }));
  };

  const signupRow = (memberId: string) => {
    const row = database.prepare("SELECT state, event_place, event_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?").get(raidId, memberId);

    return row === undefined ? null : Schema.decodeUnknownSync(raidSignupRowSchema, strictFields)(row);
  };

  const evidenceRows = () => Schema.decodeUnknownSync(Schema.Array(evidenceRowSchema))(database.prepare("SELECT member_id, updated_at, source FROM raid_withdrawals WHERE raid_id = ? ORDER BY member_id").all(raidId));

  const logCount = () => Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }))(database.prepare("SELECT COUNT(*) AS count FROM bot_log_events").get()).count;

  const restart = () => { instance = undefined; };

  const close = () => {
    objectDb.close();
    database.close();
  };

  return {
    database,
    d1,
    sql,
    env,
    transport,
    raidId,
    actorA,
    actorB,
    openInstance,
    setSignupHook: (hook: SignupHook | undefined) => { signupHook = hook; },
    web,
    card,
    addon,
    chat,
    command,
    reminder,
    signupRow,
    evidenceRows,
    logCount,
    restart,
    close,
  };
}

async function dispatchRouteChoice(
  harness: Awaited<ReturnType<typeof createReplayRouteHarness>>,
  route: ReplayRoute,
  action: "signup" | "withdraw",
  now: string,
): Promise<void> {
  if (route === "installer") {
    await (action === "signup"
      ? harness.addon({ op: "signup", command_id: "cmd-replay-a1", event_id: EVENT_ID, option: "tank" }, now)
      : harness.addon({ op: "withdraw", command_id: "cmd-replay-b2", event_id: EVENT_ID }, now));

    return;
  }

  if (route === "website" || route === "activity") {
    await (action === "signup"
      ? harness.web(harness.actorA, route, "tank", "key-replay-a1", now)
      : harness.web(harness.actorA, route, null, "key-replay-b2", now));

    return;
  }

  if (route === "card") {
    await (action === "signup"
      ? harness.card(MEMBER_A, "910000000000000001", "s", `${EVENT_ID}_tank`, now)
      : harness.card(MEMBER_A, "910000000000000002", "w", EVENT_ID, now));

    return;
  }

  if (route === "chat-event") {
    await (action === "signup"
      ? harness.chat({ eventId: EVENT_ID, option: "Tank" }, "call-replay-a1", now)
      : harness.chat({ eventId: EVENT_ID, withdraw: true }, "call-replay-b2", now));

    return;
  }

  if (route === "chat-raid") {
    await (action === "signup"
      ? harness.chat({ raid: harness.raidId, state: "in", characterId: 10 }, "call-replay-a1", now)
      : harness.chat({ raid: harness.raidId, state: "out" }, "call-replay-b2", now));

    return;
  }

  if (route === "command") {
    await (action === "signup"
      ? harness.command(MEMBER_A, ["signup", "add"], "910000000000000001", { raid: String(harness.raidId), character: "10" }, now)
      : harness.command(MEMBER_A, ["signup", "withdraw"], "910000000000000002", { raid: String(harness.raidId) }, now));

    return;
  }

  await (action === "signup"
    ? harness.reminder("in", "910000000000000001", now)
    : harness.reminder("out", "910000000000000002", now));
}

test("all keyed signup routes preserve a later withdrawal across takeover, restart, and reused timestamps", async t => {
  const routes: readonly ReplayRoute[] = ["installer", "website", "activity", "card", "chat-event", "chat-raid", "command", "reminder"];

  for (const route of routes) {
    for (const sameTimestamp of [false, true]) {
      const harness = await createReplayRouteHarness();

      t.after(() => harness.close());
      const entered = deferred();
      const resume = deferred();
      let calls = 0;

      harness.setSignupHook(async (_args, run) => {
        if (++calls === 1) {
          entered.resolve();
          await resume.promise;
        }

        return run();
      });

      const first = dispatchRouteChoice(harness, route, "signup", NOW);

      t.after(() => resume.resolve());
      await entered.promise;
      await dispatchRouteChoice(harness, route, "signup", AFTER_TAKEOVER);
      await harness.command(MEMBER_B, ["signup", "add"], "910000000000000099", { raid: String(harness.raidId), character: "20" }, AFTER_TAKEOVER);

      const beforeWithdraw = await harness.openInstance().read() ?? assert.fail("missing event before withdrawal");

      assert.equal(beforeWithdraw.attendees.find(attendee => attendee.memberId === MEMBER_A)?.status, "confirmed", route);
      assert.equal(beforeWithdraw.attendees.find(attendee => attendee.memberId === MEMBER_B)?.status, "waiting", route);

      await dispatchRouteChoice(harness, route, "withdraw", sameTimestamp ? AFTER_TAKEOVER : AFTER_WITHDRAW);
      const afterWithdraw = await harness.openInstance().read() ?? assert.fail("missing event after withdrawal");
      const promoted = afterWithdraw.attendees.find(attendee => attendee.memberId === MEMBER_B);

      assert.equal(afterWithdraw.attendees.some(attendee => attendee.memberId === MEMBER_A), false, route);
      assert.equal(promoted?.status, "confirmed", route);
      const evidenceBefore = harness.evidenceRows();
      const logsBefore = harness.logCount();

      assert.equal(evidenceBefore.length, 1, route);

      harness.restart();
      resume.resolve();
      await first;

      const afterResume = await harness.openInstance().read() ?? assert.fail("missing event after resume");
      const label = `${route} sameTimestamp=${sameTimestamp}`;

      assert.equal(afterResume.attendees.some(attendee => attendee.memberId === MEMBER_A), false, label);
      assert.equal(afterResume.version, afterWithdraw.version, label);
      assert.deepEqual(afterResume.attendees.find(attendee => attendee.memberId === MEMBER_B), promoted, label);
      assert.equal(harness.signupRow(MEMBER_A)?.state, "out", label);
      assert.equal(harness.signupRow(MEMBER_A)?.event_place, null, label);
      assert.deepEqual(harness.evidenceRows(), evidenceBefore, label);
      assert.equal(harness.logCount(), logsBefore, label);
    }
  }
});

test("EventObject.signup paused inside writeDue across restart and cross-route official card withdrawal keep the member withdrawn", async t => {
  const cross = await createReplayRouteHarness({ optional: false });

  t.after(() => cross.close());
  const entered = deferred();
  const resume = deferred();
  let calls = 0;

  cross.setSignupHook(async (_args, run) => {
    if (++calls === 1) {
      entered.resolve();
      await resume.promise;
    }

    return run();
  });

  const delayedChat = cross.chat({ eventId: EVENT_ID, option: "DPS" }, "call-cross-a1", NOW);

  t.after(() => resume.resolve());
  await entered.promise;
  await cross.chat({ eventId: EVENT_ID, option: "DPS" }, "call-cross-a1", NOW);
  await cross.card(MEMBER_A, "920000000000000002", "w", EVENT_ID, NOW);
  cross.restart();
  resume.resolve();
  await delayedChat;
  assert.equal((await cross.openInstance().read())?.attendees.some(attendee => attendee.memberId === MEMBER_A), false);
  assert.equal(cross.signupRow(MEMBER_A)?.state, "out");
  assert.deepEqual(cross.evidenceRows().map(row => row.source), ["raid_card"]);

  const inFlight = await createReplayRouteHarness();

  t.after(() => inFlight.close());
  const duePause = pauseFirstStatementRun(inFlight.d1, query => query.includes("UPDATE event_index SET work_due_at"));
  const opA = { id: "command:write-due-a", digest: "a".repeat(64) };
  const opB = { id: "command:write-due-b", digest: "b".repeat(64) };
  const staleInstance = inFlight.openInstance(duePause.db);

  const pausedWrite = staleInstance.signup(MEMBER_A, "Alpha", "tank", NOW, [], undefined, {
    operation: opA,
    character: { raidId: inFlight.raidId, characterId: 10, seenConfirmedProposals: [] },
  });

  t.after(() => duePause.release());
  await duePause.paused;
  inFlight.restart();
  const owner = inFlight.openInstance();

  const retry = await owner.signup(MEMBER_A, "Alpha", "tank", NOW, [], undefined, {
    operation: opA,
    character: { raidId: inFlight.raidId, characterId: 10, seenConfirmedProposals: [] },
  });

  assert.ok("event" in retry && retry.replayed === false);
  await owner.signup(MEMBER_A, "Alpha", null, NOW, [], undefined, { operation: opB, source: "command" });
  duePause.release();
  const resumed = await pausedWrite;

  assert.ok("event" in resumed && resumed.replayed === true);
  assert.equal((await owner.read())?.attendees.length, 0);
  assert.equal(new EventStore(inFlight.sql).hasPendingSignupCharacters(), false);
});

test("syncRaidRecord rejects unsequenced overwrites of sequenced withdrawals and rejoins while keeping sequenced and unsequenced controls", async t => {
  await t.test("delayed syncRaidMemberSignup keeps another member's sequenced withdrawal", async sub => {
    const twoMembers = await createReplayRouteHarness();

    sub.after(() => twoMembers.close());
    await twoMembers.web(twoMembers.actorB, "website", "tank", "beta-join-1", NOW);
    const pauseSync = pauseFirstStatementRun(twoMembers.d1, query => query.includes("INSERT OR IGNORE INTO raids"));
    const delayedAlpha = twoMembers.command(MEMBER_A, ["signup", "add"], "930000000000000001", { raid: String(twoMembers.raidId), character: "11" }, NOW, pauseSync.db);

    sub.after(() => pauseSync.release());
    await pauseSync.paused;
    await twoMembers.web(twoMembers.actorB, "website", null, "beta-out-1", NOW);
    assert.equal(twoMembers.signupRow(MEMBER_B)?.state, "out");
    pauseSync.release();
    await delayedAlpha;
    assert.equal(twoMembers.signupRow(MEMBER_B)?.state, "out", "delayed syncRaidMemberSignup must not restore another member's sequenced withdrawal");
    assert.equal(twoMembers.signupRow(MEMBER_B)?.event_place, null);
    assert.equal(twoMembers.signupRow(MEMBER_A)?.state, "in");

    await twoMembers.web(twoMembers.actorB, "website", "tank", "beta-rejoin-2", NOW);
    const store = new EventStore(twoMembers.sql);
    const afterRejoin = await twoMembers.openInstance().read() ?? assert.fail("missing snapshot after rejoin");

    await run(twoMembers.d1, syncRaidRecord(afterRejoin, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
    assert.equal(twoMembers.signupRow(MEMBER_B)?.state, "in", "authoritative sequenced sync must apply a newer rejoin");
  });

  await t.test("unsequenced snapshot sync keeps a sequenced withdrawal", async sub => {
    const memberSync = await createReplayRouteHarness();

    sub.after(() => memberSync.close());
    await memberSync.web(memberSync.actorB, "website", "tank", "ms-join-1", NOW);
    const staleSnapshot = await memberSync.openInstance().read() ?? assert.fail("missing snapshot with Beta");

    await memberSync.web(memberSync.actorB, "website", null, "ms-out-1", NOW);
    assert.equal(memberSync.signupRow(MEMBER_B)?.state, "out");
    await run(memberSync.d1, syncRaidRecord(staleSnapshot, NOW, undefined, { onlyWithdrawalFor: MEMBER_A }));
    assert.equal(memberSync.signupRow(MEMBER_B)?.state, "out", "unsequenced syncRaidRecord must not restore a sequenced withdrawal");
  });

  await t.test("unkeyed unchanged signup sync keeps a later sequenced withdrawal", async sub => {
    const sameMember = await createReplayRouteHarness();

    sub.after(() => sameMember.close());
    await sameMember.web(sameMember.actorA, "website", "dps", "alpha-join-1", NOW);
    const pauseUnkeyed = pauseFirstStatementRun(sameMember.d1, query => query.includes("INSERT OR IGNORE INTO raids"));
    const staleUnkeyed = run(pauseUnkeyed.db, changeRaidEventSignup(sameMember.env, withDiscordGlobalLimit(sameMember.transport, createDiscordGlobalLimit()), EVENT_ID, MEMBER_A, "dps", NOW));

    sub.after(() => pauseUnkeyed.release());
    await pauseUnkeyed.paused;
    await sameMember.web(sameMember.actorA, "website", null, "alpha-out-1", NOW);
    pauseUnkeyed.release();
    await staleUnkeyed;
    assert.equal(sameMember.signupRow(MEMBER_A)?.state, "out", "unkeyed unchanged signup sync must not restore a sequenced withdrawal");
  });

  await t.test("unsequenced withdrawal sync keeps a sequenced rejoin at the same timestamp", async sub => {
    const sameMember = await createReplayRouteHarness();

    sub.after(() => sameMember.close());
    await sameMember.command(MEMBER_A, ["signup", "add"], "930000000000000002", { raid: String(sameMember.raidId), character: "11" }, NOW);
    await sameMember.web(sameMember.actorA, "website", null, "alpha-out-2", NOW);
    const withdrewSnap = await sameMember.openInstance().read() ?? assert.fail("missing withdrawn snapshot");

    await sameMember.web(sameMember.actorA, "website", "dps", "alpha-rejoin-2", NOW);
    const rejoinSeq = new EventStore(sameMember.sql).memberDecisionSeq(MEMBER_A);

    assert.notEqual(rejoinSeq, null);
    sameMember.database.prepare("UPDATE signups SET state = 'in', event_place = 'dps:confirmed', updated_at = ?, event_decision_seq = ? WHERE raid_id = ? AND member_id = ?")
      .run(NOW, rejoinSeq, sameMember.raidId, MEMBER_A);
    await run(sameMember.d1, syncRaidRecord(withdrewSnap, NOW));
    assert.equal(sameMember.signupRow(MEMBER_A)?.state, "in", "unsequenced withdrawal sync must not overwrite a sequenced rejoin");

    const earlier = new Date(Date.parse(NOW) - 1_000).toISOString();

    sameMember.database.prepare("UPDATE signups SET state = 'out', event_place = NULL, updated_at = ?, event_decision_seq = NULL WHERE raid_id = ? AND member_id = ?")
      .run(earlier, sameMember.raidId, MEMBER_A);
    const current = await sameMember.openInstance().read() ?? assert.fail("missing current snapshot");

    await run(sameMember.d1, syncRaidRecord(current, NOW));
    assert.equal(sameMember.signupRow(MEMBER_A)?.state, "in", "unsequenced sync must still update older out rows without event_decision_seq");
  });
});

test("syncRaidRecord fences event_place updates against concurrent withdrawals and newer decisions", async t => {
  await t.test("delayed event_place update keeps a concurrent withdrawal place null", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    harness.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 11, 'in', ?, NULL)")
      .run(harness.raidId, MEMBER_A, NOW);
    const pausePlace = pauseFirstStatementRun(harness.d1, query => query.includes("UPDATE signups SET event_place = ?"));
    const delayed = harness.command(MEMBER_A, ["signup", "add"], "940000000000000001", { raid: String(harness.raidId), character: "11" }, NOW, pausePlace.db);

    sub.after(() => pausePlace.release());
    await pausePlace.paused;
    await harness.web(harness.actorA, "website", null, "place-out-1", NOW);
    const withdrawn = harness.signupRow(MEMBER_A);

    assert.equal(withdrawn?.state, "out");
    assert.equal(withdrawn?.event_place, null);
    pausePlace.release();
    await delayed;
    assert.deepEqual(harness.signupRow(MEMBER_A), withdrawn, "delayed event_place update must not write a place onto a withdrawn row");
  });

  await t.test("delayed event_place update keeps a newer sequenced role", async sub => {
    const newerRole = await createReplayRouteHarness();

    sub.after(() => newerRole.close());
    newerRole.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 11, 'in', ?, NULL)")
      .run(newerRole.raidId, MEMBER_A, NOW);
    const pauseRole = pauseFirstStatementRun(newerRole.d1, query => query.includes("UPDATE signups SET event_place = ?"));
    const staleRole = newerRole.command(MEMBER_A, ["signup", "add"], "940000000000000003", { raid: String(newerRole.raidId), character: "11" }, NOW, pauseRole.db);

    sub.after(() => pauseRole.release());
    await pauseRole.paused;
    await newerRole.web(newerRole.actorA, "website", null, "place-out-2", NOW);
    await newerRole.command(MEMBER_A, ["signup", "add"], "940000000000000004", { raid: String(newerRole.raidId), character: "10" }, NOW);
    const latest = newerRole.signupRow(MEMBER_A);

    assert.equal(latest?.event_place, "tank:confirmed");
    pauseRole.release();
    await staleRole;
    assert.deepEqual(newerRole.signupRow(MEMBER_A), latest, "delayed event_place update must not overwrite a newer sequenced role");
  });

  await t.test("non-concurrent event_place update still fills a missing place", async sub => {
    const control = await createReplayRouteHarness();

    sub.after(() => control.close());
    control.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 11, 'in', ?, NULL)")
      .run(control.raidId, MEMBER_A, NOW);
    await control.command(MEMBER_A, ["signup", "add"], "940000000000000002", { raid: String(control.raidId), character: "11" }, NOW);
    assert.equal(control.signupRow(MEMBER_A)?.state, "in");
    assert.equal(control.signupRow(MEMBER_A)?.event_place, "dps:confirmed");
  });
});

test("syncRaidRecord fences attendee writes against newer raid event versions", async t => {
  const raidVersion = (harness: Awaited<ReturnType<typeof createReplayRouteHarness>>) => Schema.decodeUnknownSync(Schema.Struct({ event_version: Schema.NullOr(Schema.Int) }))(harness.database.prepare("SELECT event_version FROM raids WHERE id = ?").get(harness.raidId)).event_version;

  await t.test("paused waiting-list signup does not undo a concurrent promotion in D1", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000001", { raid: String(harness.raidId), character: "10" }, NOW);
    const pauseWaiting = pauseFirstStatementRun(harness.d1, query => query.includes("INSERT INTO signups"));
    const staleWaiting = harness.command(MEMBER_B, ["signup", "add"], "950000000000000002", { raid: String(harness.raidId), character: "20" }, NOW, pauseWaiting.db);

    sub.after(() => pauseWaiting.release());
    await pauseWaiting.paused;
    await harness.command(MEMBER_A, ["signup", "withdraw"], "950000000000000003", { raid: String(harness.raidId) }, NOW);
    const promoted = harness.signupRow(MEMBER_B);

    assert.deepEqual(promoted, { state: "in", event_place: "tank:confirmed", event_decision_seq: null });
    assert.equal(harness.signupRow(MEMBER_A)?.state, "out");
    assert.equal(raidVersion(harness), 4);
    pauseWaiting.release();
    await staleWaiting;
    assert.deepEqual(harness.signupRow(MEMBER_B), promoted, "paused waiting-list signup must not undo a promotion");
    assert.equal(harness.signupRow(MEMBER_A)?.state, "out");
    assert.equal(raidVersion(harness), 4);
  });

  await t.test("paused waiting-list signup does not undo a promotion that already carries the member sequence", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000004", { raid: String(harness.raidId), character: "10" }, NOW);
    const pauseWaiting = pauseFirstStatementRun(harness.d1, query => query.includes("INSERT INTO signups"));
    const staleWaiting = harness.command(MEMBER_B, ["signup", "add"], "950000000000000005", { raid: String(harness.raidId), character: "20" }, NOW, pauseWaiting.db);

    sub.after(() => pauseWaiting.release());
    await pauseWaiting.paused;
    await harness.command(MEMBER_A, ["signup", "withdraw"], "950000000000000006", { raid: String(harness.raidId) }, NOW);
    const current = await harness.openInstance().read() ?? assert.fail("missing promoted event");
    const store = new EventStore(harness.sql);

    await run(harness.d1, syncRaidRecord(current, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
    const promoted = harness.signupRow(MEMBER_B);

    assert.deepEqual(promoted, { state: "in", event_place: "tank:confirmed", event_decision_seq: 2 });
    pauseWaiting.release();
    await staleWaiting;
    assert.deepEqual(harness.signupRow(MEMBER_B), promoted, "paused waiting-list signup with equal sequence must not undo a promotion");
  });

  await t.test("paused event_place update on a legacy null-version row does not undo a promotion", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000007", { raid: String(harness.raidId), character: "10" }, NOW);
    harness.database.prepare("UPDATE raids SET event_version = NULL WHERE id = ?").run(harness.raidId);
    harness.database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_place) VALUES (?, ?, 20, 'in', ?, NULL)")
      .run(harness.raidId, MEMBER_B, NOW);
    const pausePlace = pauseFirstStatementRun(harness.d1, query => query.includes("UPDATE signups SET event_place = ?"));
    const stalePlace = harness.command(MEMBER_B, ["signup", "add"], "950000000000000008", { raid: String(harness.raidId), character: "20" }, NOW, pausePlace.db);

    sub.after(() => pausePlace.release());
    await pausePlace.paused;
    await harness.command(MEMBER_A, ["signup", "withdraw"], "950000000000000009", { raid: String(harness.raidId) }, NOW);
    const promoted = harness.signupRow(MEMBER_B);

    assert.equal(promoted?.event_place, "tank:confirmed");
    pausePlace.release();
    await stalePlace;
    assert.deepEqual(harness.signupRow(MEMBER_B), promoted, "paused event_place update must not undo a promotion");
  });

  await t.test("paused insert does not materialize a row after the raid moves to a newer version", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000010", { raid: String(harness.raidId), character: "10" }, NOW);
    const pauseGhost = pauseFirstStatementRun(harness.d1, query => query.includes("INSERT INTO signups"));
    const staleGhost = harness.command(MEMBER_B, ["signup", "add"], "950000000000000011", { raid: String(harness.raidId), character: "20" }, NOW, pauseGhost.db);

    sub.after(() => pauseGhost.release());
    await pauseGhost.paused;
    harness.database.prepare("UPDATE raids SET event_version = 99 WHERE id = ?").run(harness.raidId);
    pauseGhost.release();
    await staleGhost;
    assert.equal(harness.signupRow(MEMBER_B), null, "paused insert must not write a row for an older event version");
  });

  await t.test("paused event owner sync re-reads and converges when a newer version supersedes it", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000012", { raid: String(harness.raidId), character: "10" }, NOW);
    await harness.web(harness.actorB, "website", "tank", "beta-wait-1", NOW);
    const pauseIndex = pauseFirstStatementRun(harness.d1, query => query.includes("INSERT INTO signups"));
    const staleOwner = harness.openInstance(pauseIndex.db);
    const staleEdit = staleOwner.edit(raidInput(), 3, NOW);

    sub.after(() => pauseIndex.release());
    await pauseIndex.paused;
    await harness.command(MEMBER_A, ["signup", "withdraw"], "950000000000000013", { raid: String(harness.raidId) }, NOW);
    assert.deepEqual(harness.signupRow(MEMBER_B), { state: "in", event_place: "tank:confirmed", event_decision_seq: null });
    pauseIndex.release();
    await staleEdit;
    assert.deepEqual(harness.signupRow(MEMBER_B), { state: "in", event_place: "tank:confirmed", event_decision_seq: 2 }, "stale owner sync must re-read the promoted version and converge");
    assert.equal(harness.signupRow(MEMBER_A)?.state, "out");
  });

  await t.test("non-concurrent waiting-list signup and promotion still sync to D1", async sub => {
    const harness = await createReplayRouteHarness();

    sub.after(() => harness.close());
    await harness.command(MEMBER_A, ["signup", "add"], "950000000000000014", { raid: String(harness.raidId), character: "10" }, NOW);
    await harness.command(MEMBER_B, ["signup", "add"], "950000000000000015", { raid: String(harness.raidId), character: "20" }, NOW);
    assert.equal(harness.signupRow(MEMBER_B)?.state, "reserve");
    assert.equal(harness.signupRow(MEMBER_B)?.event_place, "tank:waiting");
    await harness.command(MEMBER_A, ["signup", "withdraw"], "950000000000000016", { raid: String(harness.raidId) }, NOW);
    assert.equal(harness.signupRow(MEMBER_A)?.state, "out");
    assert.equal(harness.signupRow(MEMBER_B)?.state, "in");
    assert.equal(harness.signupRow(MEMBER_B)?.event_place, "tank:confirmed");
  });
});

test("runStoreSignupWithProjection surfaces signup obligation projection errors instead of swallowing them", async t => {
  const { database: objectDb, store } = makeStore();

  t.after(() => objectDb.close());
  store.create(EVENT_ID, raidInput(), OFFICER, NOW);
  store.applyCard(EVENT_ID, { type: "answered" });
  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", NOW, [], undefined, { updateRaidMarkers: true }));

  const failingDb: D1Database = {
    prepare: () => {
      throw new Error("simulated D1 projection outage");
    },
  };

  await assert.rejects(
    () => runStoreSignupWithProjection(store, failingDb, MEMBER_A, "Alice", null, NOW, [], undefined, { source: "addon" }),
    /simulated D1 projection outage/u,
  );
});
