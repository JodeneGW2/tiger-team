import { deferred } from "./away-fixture.ts";
import { START, END, CHANNEL, dungeonInput, raidInput, makeStore, BOT, stubDiscordFetch, interceptSignupRun } from "./event-signup-fixture.ts";
import { eventObjectModule, type StubStorage } from "./event-object-fixture.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import type { EventObjectStub } from "../src/events-object.ts";
import { runEventMaintenance } from "../src/events.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import {
  INVALID_SIGNUP_CHARACTER_ERROR,
  SIGNUP_OPERATION_CONFLICT_ERROR,
  SIGNUP_OPERATION_NOT_FOUND_ERROR,
  type SignupCharacterSelection,
} from "../src/events-signup-owner.ts";
import { drainPendingSignupCharacters, projectSignupCharacter } from "../src/events-signup-projection.ts";
import { run } from "./run-effect.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const EVENT_ID = "fedcba9876543210";

const GUILD = "200000000000000001";

const OFFICER = "400000000000000009";

const MEMBER_A = "400000000000000001";

const MEMBER_B = "400000000000000002";

const NOW = "2026-11-02T18:00:00.000Z";

const EARLIER = "2026-11-02T17:59:59.000Z";

const LATER = "2026-11-02T18:05:00.000Z";

const SECRET = "synthetic-signup-character-secret-over-32-chars";

interface EventObjectTestEnv {
  readonly DB: D1Database;
  readonly DISCORD_BOT_TOKEN?: string;
  readonly DISCORD_GUILD_ID?: string;
  readonly FORM_SECRET?: string;
  readonly PUBLIC_SITE_ORIGIN?: string;
}

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: EventObjectTestEnv) => EventObjectStub & { alarm(): Promise<void> };

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

function countRows(database: DatabaseSync, table: "event_signup_character_work" | "event_signup_receipts" | "event_signup_sequence"): number {
  return Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Finite }))(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;
}

function readSignup(database: DatabaseSync, raidId: number, memberId: string) {
  const row = database.prepare(
    "SELECT character_id, state, event_place, event_decision_seq, character_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?",
  ).get(raidId, memberId);

  if (row === undefined) return null;

  return Schema.decodeUnknownSync(Schema.Struct({
    character_id: Schema.NullOr(Schema.Finite),
    state: Schema.String,
    event_place: Schema.NullOr(Schema.String),
    event_decision_seq: Schema.NullOr(Schema.Finite),
    character_decision_seq: Schema.NullOr(Schema.Finite),
  }))(row);
}

function seedRoster(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys = ON");
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?), (?, 'Alice', 'raider', '[]', ?), (?, 'Bob', 'raider', '[]', ?)")
    .run(OFFICER, NOW, MEMBER_A, NOW, MEMBER_B, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (10, ?, 'Shield', 'One', 'warrior', 'prot', 'tank', 0), (11, ?, 'Blade', 'Alt', 'rogue', 'combat', 'melee', 0), (12, ?, 'Bolt', 'Main', 'mage', 'fire', 'ranged', 1), (20, ?, 'Other', 'Dps', 'hunter', 'bm', 'ranged', 1)")
    .run(MEMBER_A, MEMBER_A, MEMBER_A, MEMBER_B);
}

function runMaintenance(db: D1Database, object: EventObjectStub, now = NOW): Promise<void> {
  return run(db, runEventMaintenance({
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "secret",
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    ASSETS: { fetch: async () => new Response("ok") },
    EVENT_OBJECT: { getByName: () => object },
  }, now, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
}

test("EventStore opens pre-migration state, persists character work atomically with keyed official raid receipts, handles same-role supersession, and purges on removal", () => {
  const database = new DatabaseSync(":memory:");
  const input = raidInput({ optional: true });
  const snapshot = { ...input, id: EVENT_ID, creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] };

  database.exec("CREATE TABLE event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)");
  database.exec("CREATE TABLE event_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('pending', 'complete')))");
  database.exec("CREATE TABLE event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)");
  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)").run(JSON.stringify(snapshot), JSON.stringify(input));

  const store = new EventStore(sqliteEventSql(database));
  const opBase = { id: "discord:command:1", digest: "1".repeat(64) };
  const validChar: SignupCharacterSelection = { raidId: 7, characterId: 11, seenConfirmedProposals: ["p2", "p1", "p2"] };

  const invalidChars: readonly SignupCharacterSelection[] = [
    { raidId: 0, characterId: 11, seenConfirmedProposals: [] },
    { raidId: 7, characterId: -1, seenConfirmedProposals: [] },
    { raidId: 1.5, characterId: 11, seenConfirmedProposals: [] },
    { raidId: 7, characterId: 11, seenConfirmedProposals: [""] },
  ];

  for (const character of invalidChars) {
    assert.deepEqual(
      store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opBase, character }),
      { error: INVALID_SIGNUP_CHARACTER_ERROR, status: 400 },
    );
  }

  assert.equal(countRows(database, "event_signup_receipts"), 0);
  assert.equal(countRows(database, "event_signup_character_work"), 0);
  assert.equal(countRows(database, "event_signup_sequence"), 0);

  assert.ok("event" in store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { character: validChar }));
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.ok("event" in store.signup(MEMBER_A, "Alice", null, NOW, [], undefined, { operation: { id: "discord:command:out-0", digest: "0".repeat(64) }, character: validChar, updateRaidMarkers: true }));
  assert.equal(store.hasPendingSignupCharacters(), false);

  const beforeAbort = store.read();
  const seqBefore = database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"];
  const memberSeqBefore = store.memberDecisionSeq(MEMBER_A);

  database.exec("CREATE TRIGGER fail_char_work BEFORE INSERT ON event_signup_character_work BEGIN SELECT RAISE(ABORT, 'char work failure'); END");
  assert.throws(
    () => store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opBase, character: validChar, updateRaidMarkers: true }),
    /char work failure/u,
  );
  database.exec("DROP TRIGGER fail_char_work");
  assert.deepEqual(store.read(), beforeAbort);
  assert.equal(database.prepare("SELECT last_seq FROM event_signup_sequence WHERE id = 1").get()?.["last_seq"], seqBefore);
  assert.equal(store.memberDecisionSeq(MEMBER_A), memberSeqBefore);
  assert.equal(countRows(database, "event_signup_character_work"), 0);
  assert.equal(store.peekSignupReplay(MEMBER_A, opBase), null);

  database.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON event_signup_receipts BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
  assert.throws(
    () => store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opBase, character: validChar, updateRaidMarkers: true }),
    /receipt failure/u,
  );
  database.exec("DROP TRIGGER fail_receipt");
  assert.deepEqual(store.read(), beforeAbort);
  assert.equal(countRows(database, "event_signup_character_work"), 0);

  const joined = store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opBase, character: validChar, updateRaidMarkers: true });

  assert.ok("event" in joined && joined.receipt?.outcome === "applied");
  const joinedSeq = joined.receipt.decisionSeq;

  const rawPayload = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.String }))(database.prepare("SELECT payload FROM event_signup_receipts WHERE operation_id = ?").get(opBase.id)).payload;

  assert.deepEqual(Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(rawPayload))).sort(), ["after", "optionLabel", "previous", "unofficial"]);
  assert.deepEqual(store.listPendingSignupCharacters(), [{
    decisionSeq: joinedSeq,
    eventId: EVENT_ID,
    eventVersion: joined.event.version,
    raidId: 7,
    memberId: MEMBER_A,
    characterId: 11,
    optionId: "dps",
    status: "confirmed",
    decidedAt: NOW,
    seenConfirmedProposals: ["p2", "p1"],
  }]);

  const cardNoop = store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: { id: "card:noop", digest: "a".repeat(64) }, updateRaidMarkers: true });

  assert.ok("event" in cardNoop && cardNoop.receipt?.outcome === "applied" && cardNoop.receipt.changed === false);
  assert.equal(store.listPendingSignupCharacters()[0]?.decisionSeq, joinedSeq);

  const opSwitch = { id: "discord:command:2", digest: "2".repeat(64) };
  const switched = store.signup(MEMBER_A, "Alice", "dps", LATER, [], undefined, { operation: opSwitch, character: { raidId: 7, characterId: 12, seenConfirmedProposals: ["p3"] }, updateRaidMarkers: true });

  assert.ok("event" in switched && switched.receipt?.outcome === "applied" && switched.receipt.changed === false);
  assert.equal(store.memberDecisionSeq(MEMBER_A), switched.receipt.decisionSeq);
  assert.deepEqual(store.listPendingSignupCharacters().map(item => [item.decisionSeq, item.characterId]), [[switched.receipt.decisionSeq, 12]]);

  const refused = store.signup(MEMBER_A, "Alice", "dps", "2026-11-05T00:00:00.000Z", [], undefined, { operation: { id: "discord:command:late", digest: "3".repeat(64) }, character: validChar });

  assert.ok("error" in refused && refused.status === 409);
  assert.deepEqual(store.listPendingSignupCharacters().map(item => item.characterId), [12]);

  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", LATER, [], undefined, { operation: { id: "card:tank", digest: "4".repeat(64) }, updateRaidMarkers: true }));
  assert.equal(store.hasPendingSignupCharacters(), false);

  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", LATER, [], undefined, { operation: { id: "discord:command:tank-keep", digest: "6".repeat(64) }, character: { raidId: 7, characterId: 10, seenConfirmedProposals: [] } }));
  assert.equal(store.hasPendingSignupCharacters(), true);
  assert.ok("event" in store.signup(MEMBER_A, "Alice", null, LATER, [], undefined, { operation: { id: "discord:command:out-1", digest: "7".repeat(64) }, updateRaidMarkers: true }));
  assert.equal(store.hasPendingSignupCharacters(), false);

  assert.ok("event" in store.signup(MEMBER_A, "Alice", "tank", LATER, [], undefined, { operation: { id: "discord:command:3", digest: "5".repeat(64) }, character: { raidId: 7, characterId: 10, seenConfirmedProposals: [] } }));
  assert.equal(store.hasPendingSignupCharacters(), true);
  const cancelled = store.transition("cancelled", LATER);

  assert.ok("event" in cancelled);
  assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
  store.finishRemoval();
  assert.equal(countRows(database, "event_signup_character_work"), 0);
  database.close();

  for (const nonOfficial of [raidInput({ optional: false, unofficial: true }), dungeonInput()]) {
    const other = makeStore();

    other.store.create(EVENT_ID, nonOfficial, OFFICER, NOW);
    assert.ok("event" in other.store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opBase, character: validChar, updateRaidMarkers: true }));
    assert.equal(other.store.hasPendingSignupCharacters(), false);
    other.database.close();
  }
});

test("scheduled maintenance restores the selected character from the original due entry without a command retry",
  t => checkCharacterRecovery(t, "maintenance"));

test("read-only lookup leaves pending work intact and a normal retry restores scheduling after a crash",
  t => checkCharacterRecovery(t, "retry"));

async function checkCharacterRecovery(t: TestContext, recovery: "maintenance" | "retry"): Promise<void> {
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
  seedRoster(database);

  let alarm: number | null = null;
  let alarmCalls = 0;
  let getAlarmCalls = 0;
  let d1Calls = 0;
  let sqlWrites = 0;
  let failDue = false;
  let loseAlarm = false;
  let failCharacterWrite = false;
  let characterUpdates = 0;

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
    if (failDue && query.includes("event_index") && query.includes("work_due_at")) {
      throw new Error("cannot register due recovery");
    }

    if (query.includes("UPDATE signups SET character_id = ?")) {
      if (failCharacterWrite) {
        failCharacterWrite = false;
        throw new Error("simulated transient character write failure");
      }

      characterUpdates += 1;
    }

    return stmt.run();
  });

  const instrumentedDb: D1Database = {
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
      if (loseAlarm) throw new Error("stopped before alarm persistence");
      alarm = at;
      alarmCalls += 1;
    },
    getAlarm: async () => {
      getAlarmCalls += 1;

      return alarm;
    },
    deleteAlarm: async () => { alarm = null; },
  };

  const objectEnv: EventObjectTestEnv = { DB: instrumentedDb, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" };
  let object = new EventObject({ storage }, objectEnv);

  assert.ok("event" in await object.create(EVENT_ID, raidInput({ optional: true }), OFFICER, NOW));
  const store = new EventStore(sql);

  store.setPostRef("quiet-first-post", "1");
  store.savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL}:900000000000000001`);
  store.applyCard(EVENT_ID, { type: "answered" });
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  database.prepare("UPDATE event_index SET work_due_at = NULL WHERE id = ?").run(EVENT_ID);

  const d1BeforeInvalid = d1Calls;

  const invalid = await object.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, {
    operation: { id: "discord:command:bad", digest: "b".repeat(64) },
    character: { raidId, characterId: 0, seenConfirmedProposals: [] },
  });

  assert.deepEqual(invalid, { error: INVALID_SIGNUP_CHARACTER_ERROR, status: 400 });
  assert.equal(d1Calls, d1BeforeInvalid);

  const opJoin = { id: "discord:command:join-alt", digest: "1".repeat(64) };
  const charAlt: SignupCharacterSelection = { raidId, characterId: 11, seenConfirmedProposals: [] };

  failDue = true;
  await assert.rejects(() => object.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opJoin, character: charAlt }), /cannot register due recovery/u);
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.equal(store.peekSignupReplay(MEMBER_A, opJoin), null);
  failDue = false;

  alarm = null;
  loseAlarm = true;
  await assert.rejects(() => object.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opJoin, character: charAlt }), /stopped before alarm persistence/u);
  loseAlarm = false;
  assert.equal(alarm, null);
  assert.equal(store.hasPendingSignupCharacters(), true);
  assert.equal(readSignup(database, raidId, MEMBER_A), null, "caller never synced to D1");

  const dueAfterCrash = Schema.decodeUnknownSync(Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) }))(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)).work_due_at;

  assert.ok(dueAfterCrash !== null && dueAfterCrash <= Date.parse(NOW));

  if (recovery === "maintenance") {
    object = new EventObject({ storage }, objectEnv);
    await runMaintenance(instrumentedDb, object, NOW);
    const recovered = readSignup(database, raidId, MEMBER_A);

    assert.equal(recovered?.character_id, 11);
    assert.equal(recovered?.character_decision_seq, 1);
    assert.equal(store.hasPendingSignupCharacters(), false);

    return;
  }

  database.prepare("UPDATE event_index SET work_due_at = NULL WHERE id = ?").run(EVENT_ID);

  const resetCounters = () => {
    alarmCalls = 0;
    getAlarmCalls = 0;
    d1Calls = 0;
    sqlWrites = 0;
    fetchCalls = 0;
  };

  resetCounters();
  const roHit = await object.signup(MEMBER_A, "Alice", "", EARLIER, [], undefined, { operation: opJoin, character: charAlt, replayOnly: true });

  assert.ok("event" in roHit && roHit.replayed === true && roHit.event.organizerName === null);
  const roMiss = await object.signup(MEMBER_A, "Alice", "", EARLIER, [], undefined, { operation: { id: "discord:command:missing", digest: "9".repeat(64) }, replayOnly: true });

  assert.deepEqual(roMiss, { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false });
  const roConflict = await object.signup(MEMBER_A, "Alice", "", EARLIER, [], undefined, { operation: { id: opJoin.id, digest: "9".repeat(64) }, replayOnly: true });

  assert.deepEqual(roConflict, { error: SIGNUP_OPERATION_CONFLICT_ERROR, status: 409, conflict: "key_conflict" });
  assert.deepEqual([alarmCalls, getAlarmCalls, d1Calls, sqlWrites, fetchCalls], [0, 0, 0, 0, 0], "replayOnly must never write, touch D1, fetch, or inspect alarms");
  assert.equal(store.hasPendingSignupCharacters(), true);

  resetCounters();
  const replayed = await object.signup(MEMBER_A, "Alice", "dps", EARLIER, [], undefined, { operation: opJoin, character: charAlt });

  assert.ok("event" in replayed && replayed.replayed === true);
  assert.equal(alarmCalls, 1);
  assert.equal(countRows(objectDb, "event_signup_character_work"), 1);
  assert.equal(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], Date.parse(EARLIER));

  alarm = null;
  object = new EventObject({ storage }, objectEnv);
  failCharacterWrite = true;
  await runMaintenance(instrumentedDb, object, NOW);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12, "syncRaidRecord wrote default main while character projection failed");
  assert.equal(store.hasPendingSignupCharacters(), true, "transient fault must retain pending character work");
  assert.notEqual(alarm, null, "failed recovery must arm retry alarm");

  alarm = null;
  object = new EventObject({ storage }, objectEnv);
  await runMaintenance(instrumentedDb, object, NOW);
  const savedAlt = readSignup(database, raidId, MEMBER_A);

  assert.equal(savedAlt?.character_id, 11);
  assert.equal(savedAlt?.character_decision_seq, 1);
  assert.equal(store.hasPendingSignupCharacters(), false);

  const updatesBeforeReplay = characterUpdates;
  const replayDone = await object.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, { operation: opJoin, character: charAlt });

  assert.ok("event" in replayDone && replayDone.replayed === true);
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.equal(characterUpdates, updatesBeforeReplay);

  const versionBeforeSwitch = (await object.read())?.version;
  const opSwitch = { id: "discord:command:switch-main", digest: "2".repeat(64) };

  const switched = await object.signup(MEMBER_A, "Alice", "dps", LATER, [], undefined, {
    operation: opSwitch,
    character: { raidId, characterId: 12, seenConfirmedProposals: [] },
  });

  assert.ok("event" in switched && switched.receipt?.outcome === "applied" && switched.receipt.changed === false);
  assert.equal(switched.event.version, versionBeforeSwitch);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11, "caller has not synced switch yet");
  object = new EventObject({ storage }, objectEnv);
  await object.alarm();
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_decision_seq, switched.receipt.decisionSeq);
  assert.equal(store.hasPendingSignupCharacters(), false);

  const opImmediate = { id: "discord:command:immediate", digest: "3".repeat(64) };

  const immediate = await object.signup(MEMBER_A, "Alice", "dps", LATER, [], undefined, {
    operation: opImmediate,
    character: { raidId, characterId: 11, seenConfirmedProposals: [] },
  });

  assert.ok("event" in immediate && immediate.receipt?.outcome === "applied");
  await run(d1, syncRaidRecord(immediate.event, LATER, undefined, { decisionSeq: id => (id === MEMBER_A ? immediate.receipt?.decisionSeq ?? null : null) }));

  const projected = await run(d1, projectSignupCharacter({
    eventId: EVENT_ID,
    raidId,
    memberId: MEMBER_A,
    characterId: 11,
    optionId: "dps",
    status: "confirmed",
    version: immediate.event.version,
    decisionSeq: immediate.receipt.decisionSeq,
    now: LATER,
    seenConfirmedProposals: [],
  }));

  assert.deepEqual(projected, { updated: true });
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  await object.alarm();
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);

  const opPast = { id: "discord:command:past-end", digest: "4".repeat(64) };

  assert.ok("event" in await object.signup(MEMBER_A, "Alice", "dps", LATER, [], undefined, {
    operation: opPast,
    character: { raidId, characterId: 12, seenConfirmedProposals: [] },
  }));
  const originalNow = Date.now;

  Date.now = () => Date.parse(END) + 60_000;

  try {
    failCharacterWrite = true;
    alarm = null;
    await assert.rejects(() => object.wake(), /simulated transient character write failure/u);
    assert.notEqual(alarm, null);
    assert.notEqual(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], null);
    assert.equal(store.hasPendingSignupCharacters(), true);
    await object.wake();
    assert.equal(store.hasPendingSignupCharacters(), false);
    assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);
    await object.wake();
    assert.equal(database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["work_due_at"], null);
  } finally {
    Date.now = originalNow;
  }
}

test("projectSignupCharacter and drainPendingSignupCharacters enforce officer snapshots, waiting promotion, rejoin fencing, cancellation, archived/ownership checks, and unsynced version retention", async t => {
  const { database, d1 } = openMigratedDatabase();
  const { database: objectDb, store } = makeStore();

  t.after(() => {
    objectDb.close();
    database.close();
  });

  seedRoster(database);
  const created = store.create(EVENT_ID, raidInput({ optional: true, dps: 1 }), OFFICER, NOW);

  assert.ok("event" in created);
  await run(d1, syncRaidRecord(created.event, NOW));
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  assert.ok("event" in store.signup(MEMBER_B, "Bob", "dps", NOW));

  const waitJoin = store.signup(MEMBER_A, "Alice", "dps", NOW, [], undefined, {
    operation: { id: "discord:command:wait", digest: "1".repeat(64) },
    character: { raidId, characterId: 11, seenConfirmedProposals: [] },
  });

  assert.ok("event" in waitJoin && waitJoin.receipt?.outcome === "applied" && waitJoin.receipt.after?.status === "waiting");
  const bobLeft = store.signup(MEMBER_B, "Bob", null, NOW);

  assert.ok("event" in bobLeft);
  assert.equal(bobLeft.event.attendees.find(item => item.memberId === MEMBER_A)?.status, "confirmed");

  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: created.event.version })), 0);
  assert.equal(store.hasPendingSignupCharacters(), true);
  assert.equal(await run(d1, drainPendingSignupCharacters(store)), 0);
  assert.equal(store.hasPendingSignupCharacters(), true);

  await run(d1, syncRaidRecord(bobLeft.event, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.deepEqual(readSignup(database, raidId, MEMBER_A), {
    character_id: 11,
    state: "in",
    event_place: "dps:confirmed",
    event_decision_seq: waitJoin.receipt.decisionSeq,
    character_decision_seq: waitJoin.receipt.decisionSeq,
  });
  assert.equal(store.hasPendingSignupCharacters(), false);

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at) VALUES ('prop-draft', ?, ?, 'draft', ?, ?)")
    .run(raidId, OFFICER, START, NOW);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-draft', ?, ?, 12, 'ranged', 'main', 1, 'in', ?)")
    .run(raidId, MEMBER_A, NOW);
  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('prop-other', ?, ?, 'confirmed', ?, ?, ?, ?)")
    .run(raidId, OFFICER, START, NOW, OFFICER, NOW);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-other', ?, ?, 20, 'ranged', 'main', 1, 'none', '')")
    .run(raidId, MEMBER_B);

  const enqueueSwitch = (id: string, characterId: number, now: string, seenConfirmedProposals: readonly string[]) => {
    const res = store.signup(MEMBER_A, "Alice", "dps", now, [], undefined, {
      operation: { id, digest: id.padEnd(64, "x") },
      character: { raidId, characterId, seenConfirmedProposals },
    });

    assert.ok("event" in res && res.receipt?.outcome === "applied");

    return res;
  };

  enqueueSwitch("op:draft-ok", 12, NOW, []);
  await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version }));
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('prop-skew', ?, ?, 'confirmed', ?, ?, ?, ?)")
    .run(raidId, OFFICER, START, EARLIER, OFFICER, EARLIER);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-skew', ?, ?, 12, 'ranged', 'main', 1, 'in', ?)")
    .run(raidId, MEMBER_A, NOW);
  enqueueSwitch("op:unseen-prop", 11, NOW, []);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);
  assert.equal(store.hasPendingSignupCharacters(), false);

  enqueueSwitch("op:seen-prop", 11, NOW, ["prop-skew"]);
  await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version }));
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);

  database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('prop-future', ?, ?, 'confirmed', ?, ?, ?, ?)")
    .run(raidId, OFFICER, START, LATER, OFFICER, LATER);
  database.prepare("INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES ('prop-future', ?, ?, 11, 'melee', 'main', 1, 'in', ?)")
    .run(raidId, MEMBER_A, NOW);
  enqueueSwitch("op:future-prop", 12, NOW, ["prop-skew", "prop-future"]);
  await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version }));
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);

  database.prepare("UPDATE characters SET archived_at = ? WHERE id = 12").run(LATER);
  enqueueSwitch("op:archived", 12, LATER, ["prop-skew", "prop-future"]);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  assert.equal(store.hasPendingSignupCharacters(), false);

  enqueueSwitch("op:wrong-owner", 20, LATER, ["prop-skew", "prop-future"]);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  assert.equal(store.hasPendingSignupCharacters(), false);
  database.prepare("UPDATE characters SET archived_at = NULL WHERE id = 12").run();

  const stale = enqueueSwitch("op:stale-rejoin", 12, LATER, ["prop-skew", "prop-future"]);

  database.prepare("UPDATE signups SET event_decision_seq = ? WHERE raid_id = ? AND member_id = ?").run((stale.receipt?.decisionSeq ?? 0) + 10, raidId, MEMBER_A);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  database.prepare("UPDATE signups SET event_decision_seq = ? WHERE raid_id = ? AND member_id = ?").run(stale.receipt?.decisionSeq ?? 1, raidId, MEMBER_A);

  const staleChar = enqueueSwitch("op:stale-char-seq", 12, LATER, ["prop-skew", "prop-future"]);
  const staleCharSeq = staleChar.receipt?.decisionSeq ?? 0;

  database.prepare("UPDATE signups SET character_decision_seq = ? WHERE raid_id = ? AND member_id = ?").run(staleCharSeq + 5, raidId, MEMBER_A);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  database.prepare("UPDATE signups SET character_decision_seq = ? WHERE raid_id = ? AND member_id = ?").run(staleCharSeq, raidId, MEMBER_A);

  assert.ok("event" in store.signup(MEMBER_A, "Alice", "dps", LATER, [], undefined, {
    operation: { id: "op:wrong-raid", digest: "w".repeat(64) },
    character: { raidId: raidId + 999, characterId: 12, seenConfirmedProposals: ["prop-skew", "prop-future"] },
  }));
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  assert.equal(store.hasPendingSignupCharacters(), false);

  database.prepare("UPDATE signups SET state = 'out', roster_omitted_at = ? WHERE raid_id = ? AND member_id = ?").run(LATER, raidId, MEMBER_A);
  enqueueSwitch("op:omitted", 12, LATER, ["prop-skew", "prop-future"]);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 11);
  database.prepare("UPDATE signups SET state = 'in', roster_omitted_at = NULL WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER_A);

  assert.deepEqual(await run(d1, projectSignupCharacter({
    eventId: EVENT_ID,
    raidId,
    memberId: MEMBER_A,
    characterId: 20,
    optionId: "dps",
    status: "confirmed",
    version: bobLeft.event.version,
    decisionSeq: undefined,
    now: LATER,
    seenConfirmedProposals: [],
  })), { updated: false });
  assert.deepEqual(await run(d1, projectSignupCharacter({
    eventId: "0000000000000000",
    raidId,
    memberId: MEMBER_A,
    characterId: 12,
    optionId: "dps",
    status: "confirmed",
    version: bobLeft.event.version,
    decisionSeq: undefined,
    now: LATER,
    seenConfirmedProposals: [],
  })), { updated: false });
  assert.deepEqual(await run(d1, projectSignupCharacter({
    eventId: EVENT_ID,
    raidId,
    memberId: MEMBER_A,
    characterId: 12,
    optionId: "dps",
    status: "confirmed",
    version: bobLeft.event.version - 1,
    decisionSeq: undefined,
    now: LATER,
    seenConfirmedProposals: [],
  })), { updated: false });
  assert.deepEqual(await run(d1, projectSignupCharacter({
    eventId: EVENT_ID,
    raidId,
    memberId: MEMBER_A,
    characterId: 12,
    optionId: "dps",
    status: "confirmed",
    version: bobLeft.event.version,
    decisionSeq: undefined,
    now: LATER,
    seenConfirmedProposals: [],
  })), { updated: true });
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);

  database.prepare("UPDATE raids SET status = 'cancelled' WHERE id = ?").run(raidId);
  enqueueSwitch("op:cancelled", 11, LATER, ["prop-skew", "prop-future"]);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: bobLeft.event.version })), 1);
  assert.equal(readSignup(database, raidId, MEMBER_A)?.character_id, 12);
  assert.equal(store.hasPendingSignupCharacters(), false);
});

test("character recovery handles multi-batch saturation, rapid single-member toggles, concurrent duplicate replay, mid-drain cancellation, and partial-skip cursors", async t => {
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
  database.exec("PRAGMA foreign_keys = ON");

  const totalMembers = 130;
  const insertMember = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)");
  const insertChar = database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'rogue', 'combat', 'melee', ?)");
  const memberIds: string[] = [];

  for (let index = 1; index <= totalMembers; index += 1) {
    const memberId = String(500000000000000000n + BigInt(index));

    memberIds.push(memberId);
    insertMember.run(memberId, `Member${index}`, NOW);
    insertChar.run(index * 10 + 1, memberId, "Main", `M${index}`, 1);
    insertChar.run(index * 10 + 2, memberId, "Alt", `A${index}`, 0);
  }

  let failAtUpdate = 105;
  let updateAttempts = 0;

  const wrapSat = (query: string, statement: D1PreparedStatement) => interceptSignupRun(statement, async stmt => {
    if (query.includes("UPDATE signups SET character_id = ?")) {
      updateAttempts += 1;

      if (updateAttempts === failAtUpdate) {
        failAtUpdate = -1;
        throw new Error("mid-batch transient fault");
      }
    }

    return stmt.run();
  });

  const satDb: D1Database = { prepare: query => wrapSat(query, d1.prepare(query)) };
  let alarm: number | null = null;

  const storage: StubStorage = {
    sql,
    transactionSync,
    setAlarm: async at => { alarm = at; },
    getAlarm: async () => alarm,
    deleteAlarm: async () => { alarm = null; },
  };

  const objectEnv: EventObjectTestEnv = { DB: satDb, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD, FORM_SECRET: SECRET, PUBLIC_SITE_ORIGIN: "https://tiger.test" };
  let object = new EventObject({ storage }, objectEnv);

  assert.ok("event" in await object.create(EVENT_ID, raidInput({ optional: true, capacity: 40, dps: 30 }), OFFICER, NOW));
  const store = new EventStore(sql);

  store.savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL}:900000000000000001`);
  store.applyCard(EVENT_ID, { type: "answered" });
  const raidId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }))(database.prepare("SELECT id FROM raids WHERE event_id = ?").get(EVENT_ID)).id;

  for (let index = 0; index < memberIds.length; index += 1) {
    const memberId = memberIds[index] ?? assert.fail("missing member id");
    const altId = (index + 1) * 10 + 2;

    assert.ok("event" in store.signup(memberId, `Member${index + 1}`, "dps", NOW, [], undefined, {
      operation: { id: `sat:join:${index + 1}`, digest: String(index + 1).padStart(64, "0") },
      character: { raidId, characterId: altId, seenConfirmedProposals: [] },
      updateRaidMarkers: true,
    }));
  }

  assert.equal(countRows(objectDb, "event_signup_character_work"), totalMembers);
  await assert.rejects(() => object.alarm(), /mid-batch transient fault/u);
  assert.equal(countRows(objectDb, "event_signup_character_work"), totalMembers - 104);
  assert.notEqual(alarm, null);

  object = new EventObject({ storage }, objectEnv);
  await object.alarm();
  assert.equal(store.hasPendingSignupCharacters(), false);

  for (let index = 0; index < memberIds.length; index += 1) {
    const memberId = memberIds[index] ?? assert.fail("missing member id");
    const altId = (index + 1) * 10 + 2;

    assert.equal(readSignup(database, raidId, memberId)?.character_id, altId, `member ${index + 1} must have selected alt`);
  }

  const firstMember = memberIds[0] ?? assert.fail("missing first member");

  for (let toggle = 1; toggle <= 50; toggle += 1) {
    const characterId = toggle % 2 === 0 ? 11 : 12;

    assert.ok("event" in store.signup(firstMember, "Member1", "dps", LATER, [], undefined, {
      operation: { id: `sat:toggle:${toggle}`, digest: `t${toggle}`.padStart(64, "0") },
      character: { raidId, characterId, seenConfirmedProposals: [] },
      updateRaidMarkers: true,
    }));
  }

  assert.equal(countRows(objectDb, "event_signup_character_work"), 1);
  updateAttempts = 0;
  await object.alarm();
  assert.equal(updateAttempts, 1);
  assert.equal(readSignup(database, raidId, firstMember)?.character_id, 11);

  const enteredOutRead = deferred();
  const releaseOutRead = deferred();
  let holdOutRead = true;

  const wrapRace = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapRace(query, stmt.bind(...values)),
    first: () => stmt.first(),
    run: () => stmt.run(),
    all: async () => {
      if (holdOutRead && query.includes("FROM raids r") && query.includes("s.state = 'out'")) {
        holdOutRead = false;
        enteredOutRead.resolve();
        await releaseOutRead.promise;
      }

      return stmt.all();
    },
  });

  const raceObject = new EventObject({ storage }, { ...objectEnv, DB: { prepare: query => wrapRace(query, d1.prepare(query)) } });
  const dupOp = { id: "sat:dup-op", digest: "d".repeat(64) };
  const dupChar: SignupCharacterSelection = { raidId, characterId: 12, seenConfirmedProposals: [] };
  const pendingFirst = raceObject.signup(firstMember, "Member1", "dps", LATER, [], undefined, { operation: dupOp, character: dupChar });

  await enteredOutRead.promise;
  const second = await raceObject.signup(firstMember, "Member1", "dps", LATER, [], undefined, { operation: dupOp, character: dupChar });

  releaseOutRead.resolve();
  const first = await pendingFirst;

  assert.ok("event" in second && second.replayed === false);
  assert.ok("event" in first && first.replayed === true);
  assert.equal(countRows(objectDb, "event_signup_character_work"), 1);
  await object.alarm();
  assert.equal(store.hasPendingSignupCharacters(), false);

  const currentVersion = (store.read()?.version ?? assert.fail("missing event"));
  const m2 = memberIds[1] ?? assert.fail("missing member 2");
  const m3 = memberIds[2] ?? assert.fail("missing member 3");

  assert.ok("event" in store.signup(firstMember, "Member1", "dps", LATER, [], undefined, { operation: { id: "cur:1", digest: "c1".padStart(64, "0") }, character: { raidId, characterId: 11, seenConfirmedProposals: [] } }));
  assert.ok("event" in store.signup(m2, "Member2", "dps", LATER, [], undefined, { operation: { id: "cur:2", digest: "c2".padStart(64, "0") }, character: { raidId, characterId: 21, seenConfirmedProposals: [] } }));
  assert.ok("event" in store.signup(m3, "Member3", "dps", LATER, [], undefined, { operation: { id: "cur:3", digest: "c3".padStart(64, "0") }, character: { raidId, characterId: 31, seenConfirmedProposals: [] } }));
  const seqM2 = store.listPendingSignupCharacters().find(item => item.memberId === m2)?.decisionSeq ?? assert.fail("missing m2 work");

  objectDb.prepare("UPDATE event_signup_character_work SET event_version = ? WHERE decision_seq = ?").run(currentVersion + 5, seqM2);
  assert.equal(await run(d1, drainPendingSignupCharacters(store, { syncedVersion: currentVersion, batchLimit: 2 })), 2);
  assert.deepEqual(store.listPendingSignupCharacters().map(item => item.decisionSeq), [seqM2]);
  objectDb.prepare("UPDATE event_signup_character_work SET event_version = ? WHERE decision_seq = ?").run(currentVersion, seqM2);

  assert.ok("event" in store.signup(firstMember, "Member1", "dps", LATER, [], undefined, { operation: { id: "cur:4", digest: "c4".padStart(64, "0") }, character: { raidId, characterId: 12, seenConfirmedProposals: [] } }));
  let cancelWrites = 0;

  const wrapCancel = (query: string, statement: D1PreparedStatement) => interceptSignupRun(statement, async stmt => {
    if (query.includes("UPDATE signups SET character_id = ?")) {
      cancelWrites += 1;
      store.transition("cancelled", LATER);
    }

    return stmt.run();
  });

  await run({ prepare: query => wrapCancel(query, d1.prepare(query)) }, drainPendingSignupCharacters(store, {
    syncedVersion: currentVersion,
    isEventClosed: () => store.read()?.status === "cancelled",
  }));
  assert.equal(cancelWrites, 1, "remaining row after cancellation must clear without D1 write");
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.equal(readSignup(database, raidId, firstMember)?.character_id, 11, "cancelled member must keep previous character");
});
