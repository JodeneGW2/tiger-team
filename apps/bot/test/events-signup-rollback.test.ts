import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { eventObjectModule } from "./event-object-fixture.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { nonNegativeInt, positiveInt, strictFields } from "@tiger/core/schema";
import type { D1Database } from "@tiger/core/d1-types";
import { openMigratedDatabase, requireRow, selectRow } from "../../../packages/core/test/data-test-adapter.ts";
import { decodeEventInput, decodeEventSnapshot, roleOptions, type EventInput } from "../src/events-domain.ts";
import type { EventObjectStub } from "../src/events-object.ts";
import { runEventPublish } from "../src/events-publish-action.ts";
import { runEventCancel } from "../src/events-cancel-action.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run } from "./run-effect.ts";
import { SIGNUP_OPERATION_CONFLICT_ERROR, SIGNUP_OPERATION_NOT_FOUND_ERROR, type SignupCallOptions } from "../src/events-signup-owner.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const EVENT_ID = "abcdef0123456789";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000002";

const OFFICER_ID = "400000000000000009";

const NOW = "2026-11-02T18:00:00.000Z";

const START = "2026-11-04T02:00:00.000Z";

const END = "2026-11-04T04:00:00.000Z";

const SECRET = "synthetic-rollback-secret-over-32-chars";

const MEMBER_A = "400000000000000011";

const MEMBER_B = "400000000000000012";

const MEMBER_C = "400000000000000013";

const MEMBER_D = "400000000000000014";

const MEMBER_E = "400000000000000015";

const MEMBER_F = "400000000000000016";

const MEMBER_G = "400000000000000017";

const MEMBER_H = "400000000000000018";

const priorSeatSchema = Schema.Struct({
  optionId: Schema.String,
  status: Schema.Literals(["confirmed", "waiting"]),
  joinedAt: Schema.String,
  sequence: Schema.Int,
});

const priorAppliedPayloadSchema = Schema.Struct({
  optionLabel: Schema.NullOr(Schema.String),
  unofficial: Schema.Boolean,
  previous: Schema.NullOr(priorSeatSchema),
  after: Schema.NullOr(priorSeatSchema),
});

const priorRefusedPayloadSchema = Schema.Struct({
  error: Schema.String,
  status: Schema.Literals([400, 403, 404, 409, 410]),
});

const priorReceiptSchema = Schema.Struct({
  digest: Schema.String,
  decision_seq: positiveInt,
  event_version: positiveInt,
  outcome: Schema.Literals(["applied", "refused"]),
  changed: Schema.Literals([0, 1]),
  payload: Schema.String,
});

const countSchema = Schema.Struct({ n: nonNegativeInt });

const columnNameSchema = Schema.Struct({ name: Schema.String });

const sequenceSchema = Schema.Struct({ last_seq: nonNegativeInt });

const raidIdSchema = Schema.Struct({ id: positiveInt });

const signupProjectionSchema = Schema.Struct({
  character_id: Schema.NullOr(positiveInt),
  state: Schema.String,
  event_decision_seq: Schema.NullOr(positiveInt),
  character_decision_seq: Schema.NullOr(positiveInt),
});

const withdrawalEvidenceSchema = Schema.Struct({
  source: Schema.String,
  event_decision_seq: Schema.NullOr(positiveInt),
});

const snapshotSchema = Schema.Struct({ snapshot: Schema.String });

interface StubStorage {
  readonly sql: EventSql;
  transactionSync<Result>(closure: () => Result): Result;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

type EventOwnerClass = new (
  ctx: { readonly storage: StubStorage },
  env: {
    readonly DB: D1Database;
    readonly DISCORD_BOT_TOKEN?: string;
    readonly DISCORD_GUILD_ID?: string;
    readonly FORM_SECRET?: string;
    readonly PUBLIC_SITE_ORIGIN?: string;
  },
) => EventObjectStub & { alarm(): Promise<void> };

async function loadEventOwner(): Promise<EventOwnerClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventOwnerClass => value instanceof Function) }))(loaded).EventObject;
}

function raidInput(optional = true): EventInput {
  return decodeEventInput({
    kind: "raid",
    optional,
    title: "Karazhan",
    description: "",
    startsAt: START,
    endsAt: END,
    timeZone: "America/Chicago",
    channelId: CHANNEL_ID,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 1, healer: 2, dps: 7 }),
    reminderMinutes: [30],
    repeat: null,
  });
}

function countTable(database: DatabaseSync, table: string): number {
  return requireRow(database, `SELECT COUNT(*) AS n FROM ${table}`, [], countSchema).n;
}

function columnNames(database: DatabaseSync, table: string): readonly string[] {
  return Schema.decodeUnknownSync(Schema.Array(columnNameSchema))(database.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all()).map(column => column.name);
}

function trackedEventSql(database: DatabaseSync) {
  const base = sqliteEventSql(database);
  const baseTransaction = base.transactionSync ?? assert.fail("sqliteEventSql did not provide transactionSync.");
  let nonSelect = 0;

  const sql: EventSql = {
    exec: (query, ...bindings) => {
      if (!query.trimStart().toUpperCase().startsWith("SELECT")) nonSelect += 1;

      return base.exec(query, ...bindings);
    },
    transactionSync: closure => baseTransaction(closure),
  };

  return {
    sql,
    transactionSync: baseTransaction,
    reset: () => { nonSelect = 0; },
    writes: () => nonSelect,
  };
}

function createOwner(EventOwner: EventOwnerClass, sql: EventSql, transactionSync: StubStorage["transactionSync"], d1: D1Database) {
  let alarm: number | null = null;

  return new EventOwner({
    storage: {
      sql,
      transactionSync,
      setAlarm: async at => { alarm = at; },
      getAlarm: async () => alarm,
      deleteAlarm: async () => { alarm = null; },
    },
  }, {
    DB: d1,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD_ID,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
  });
}

function seedMembers(database: DatabaseSync, members: readonly string[]): void {
  for (const [index, memberId] of members.entries()) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(memberId, `Member${index}`, NOW);
    database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, 'Synthetic', 'warrior', 'arms', 'melee', 1)").run(100 + index, memberId, `Hero${index}`);
  }
}

function withPriorTables(database: DatabaseSync, write: () => void): void {
  const tables = ["event_signup_member_seq", "event_signup_character_work", "event_signup_obligations"];

  for (const table of tables) database.exec(`CREATE TEMP TABLE saved_${table} AS SELECT * FROM ${table}`);

  try {
    write();
  } finally {
    for (const table of tables) {
      database.exec(`DELETE FROM ${table}; INSERT INTO ${table} SELECT * FROM saved_${table}; DROP TABLE saved_${table}`);
    }
  }
}

test("a web publication retry restores the index after the owner saved a draft change", async t => {
  const db = new DatabaseSync(":memory:");
  const { database, d1 } = openMigratedDatabase();

  t.after(() => {
    database.close();
    db.close();
  });
  const tracked = trackedEventSql(db);
  const owner = createOwner(await loadEventOwner(), tracked.sql, tracked.transactionSync, d1);
  const store = new EventStore(tracked.sql);
  const created = store.create(EVENT_ID, { ...raidInput(), kind: "general", optional: false, status: "draft" }, OFFICER_ID, NOW);

  assert.ok("event" in created);
  const actor = { memberId: OFFICER_ID, canManage: true, isOwner: true, displayName: "Officer", roles: [] };

  const publish = async (source: "website" | "activity") => run(d1, runEventPublish({
    FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "test", DISCORD_GUILD_ID: GUILD_ID,
  }, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), {
    memberId: OFFICER_ID, eventId: EVENT_ID, version: created.event.version, source, now: NOW,
    verified: { actor, channel: { id: CHANNEL_ID, name: "events" }, stub: owner, event: await owner.read() ?? assert.fail("missing event") },
  }));

  database.exec("CREATE TRIGGER fail_publish BEFORE INSERT ON event_index BEGIN SELECT RAISE(ABORT, 'index write failed'); END");
  assert.equal((await publish("website")).kind, "unknown_commit");
  const saved = store.read() ?? assert.fail("missing event");

  assert.equal(saved.status, "published");
  assert.equal((await publish("activity")).kind, "unknown_commit");
  database.exec("DROP TRIGGER fail_publish");
  assert.equal((await publish("website")).kind, "applied");
  assert.equal(store.read()?.version, saved.version);
  assert.equal(database.prepare("SELECT indexed_version FROM event_index WHERE id = ?").get(EVENT_ID)?.["indexed_version"], saved.version);
});

test("a web cancellation retry repairs the raid record before reporting success", async t => {
  const db = new DatabaseSync(":memory:");
  const { database, d1 } = openMigratedDatabase();

  t.after(() => {
    database.close();
    db.close();
  });
  const tracked = trackedEventSql(db);
  const owner = createOwner(await loadEventOwner(), tracked.sql, tracked.transactionSync, d1);
  const store = new EventStore(tracked.sql);
  const created = store.create(EVENT_ID, raidInput(), OFFICER_ID, NOW);

  assert.ok("event" in created);
  await run(d1, syncRaidRecord(created.event, NOW));

  const env = {
    DB: d1, FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "test", DISCORD_GUILD_ID: GUILD_ID,
    EVENT_OBJECT: { getByName: () => owner },
  };

  const actor = { memberId: OFFICER_ID, canManage: true, isOwner: true, displayName: "Officer", roles: [] };

  const cancel = (source: "website" | "activity") => run(env, runEventCancel(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), {
    memberId: OFFICER_ID, verifiedMember: actor, eventId: EVENT_ID, version: created.event.version, source, now: NOW,
  }, () => Effect.promise(async () => ({ stub: owner, event: await owner.read() ?? assert.fail("missing event") }))));

  database.exec("CREATE TRIGGER fail_cancel BEFORE UPDATE ON raids WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'raid copy failed'); END");
  assert.equal((await cancel("website")).kind, "unknown_commit");
  const saved = store.read() ?? assert.fail("missing cancellation");

  assert.equal(saved.status, "cancelled");
  assert.equal(database.prepare("SELECT status FROM raids WHERE event_id = ?").get(EVENT_ID)?.["status"], "planned");
  assert.equal((await cancel("activity")).kind, "unknown_commit");
  database.exec("DROP TRIGGER fail_cancel");
  assert.equal((await cancel("website")).kind, "applied");
  assert.equal(store.read()?.version, saved.version);
  assert.equal(database.prepare("SELECT status FROM raids WHERE event_id = ?").get(EVENT_ID)?.["status"], "cancelled");
});

test("a prior Worker rejoin at the same time supersedes a pending withdrawal and character selection", async t => {
  const db = new DatabaseSync(":memory:");
  const { database, d1 } = openMigratedDatabase();

  t.after(() => {
    db.close();
    database.close();
  });
  seedMembers(database, [MEMBER_A, MEMBER_B, MEMBER_C, MEMBER_D, MEMBER_E]);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (201, ?, 'Alt', 'Synthetic', 'warrior', 'arms', 'melee', 0)").run(MEMBER_B);
  const store = new EventStore(sqliteEventSql(db));
  const created = store.create(EVENT_ID, raidInput(), OFFICER_ID, NOW);

  assert.ok("event" in created);
  await run(d1, syncRaidRecord(created.event, NOW));
  const raidId = requireRow(database, "SELECT id FROM raids WHERE event_id = ?", [EVENT_ID], raidIdSchema).id;

  const choice = (member: string, option: string | null, seq: number, characterId?: number) => {
    const result = store.signup(member, "Member", option, NOW, [], undefined, {
      operation: { id: `addon:choice-${seq}`, digest: seq.toString(16).repeat(64) },
      updateRaidMarkers: true,
      source: option === null ? "addon" : undefined,
      character: characterId === undefined ? undefined : { raidId, characterId, seenConfirmedProposals: [] },
    });

    assert.equal(result.receipt?.decisionSeq, seq);
    assert.equal(result.receipt?.outcome, option === "invalid" ? "refused" : "applied");

    return result.receipt?.changed;
  };

  assert.equal(choice(MEMBER_A, "dps", 1), true);
  assert.equal(choice(MEMBER_A, null, 2), true);
  assert.equal(choice(MEMBER_B, "dps", 3, 201), true);
  assert.equal(choice(MEMBER_C, "dps", 4), true);
  assert.equal(choice(MEMBER_C, null, 5), true);
  assert.equal(choice(MEMBER_D, "dps", 6, 103), true);
  assert.equal(choice(MEMBER_E, "dps", 7), true);
  assert.equal(choice(MEMBER_E, null, 8), true);
  withPriorTables(db, () => {
    assert.equal(choice(MEMBER_A, "dps", 9), true);
    assert.equal(choice(MEMBER_B, null, 10), true);
    assert.equal(choice(MEMBER_B, "dps", 11), true);
    assert.equal(choice(MEMBER_C, "dps", 12), true);
    assert.equal(choice(MEMBER_D, "dps", 13), false);
    assert.equal(choice(MEMBER_E, "invalid", 14), false);
  });

  const seed = database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at, event_decision_seq) VALUES (?, ?, ?, ?, ?, ?)");

  seed.run(raidId, MEMBER_A, 100, "in", NOW, 1);
  seed.run(raidId, MEMBER_C, 102, "out", NOW, 5);
  seed.run(raidId, MEMBER_E, 104, "in", NOW, 7);
  const reopened = new EventStore(sqliteEventSql(db));
  const current = reopened.read() ?? assert.fail("missing event");

  assert.equal(current.attendees.length, 4);
  database.exec(`CREATE TRIGGER prevent_stale_out BEFORE UPDATE ON signups
    WHEN NEW.member_id = '${MEMBER_A}' AND NEW.state = 'out'
    BEGIN SELECT RAISE(ABORT, 'stale withdrawal before sync'); END`);
  reopened.savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL_ID}:900000000000000001`);
  reopened.applyCard(EVENT_ID, { type: "answered" });
  reopened.delivered(current.version);
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: "900000000000000001" }));
  const tracked = trackedEventSql(db);
  const owner = createOwner(await loadEventOwner(), tracked.sql, tracked.transactionSync, d1);

  await owner.alarm();
  assert.equal(reopened.hasPendingSignupObligations(), false);
  assert.equal(reopened.hasPendingSignupCharacters(), false);

  const signup = (member: string) => requireRow(database, "SELECT character_id, state, event_decision_seq, character_decision_seq FROM signups WHERE member_id = ?", [member], signupProjectionSchema);

  assert.deepEqual(signup(MEMBER_A), { character_id: 100, state: "in", event_decision_seq: 9, character_decision_seq: null });
  assert.deepEqual(signup(MEMBER_B), { character_id: 101, state: "in", event_decision_seq: 11, character_decision_seq: null });
  assert.deepEqual(signup(MEMBER_C), { character_id: 102, state: "in", event_decision_seq: 12, character_decision_seq: null });
  assert.equal(signup(MEMBER_D).character_decision_seq, 6);
  assert.equal(signup(MEMBER_E).state, "out");
  assert.equal(countTable(database, "raid_withdrawals"), 1);
  assert.deepEqual(requireRow(database, "SELECT source, event_decision_seq FROM raid_withdrawals WHERE member_id = ?", [MEMBER_E], withdrawalEvidenceSchema), { source: "addon", event_decision_seq: 8 });
});

test("reopening a completed prior removal clears retained member data and keeps the deletion marker", t => {
  const db = new DatabaseSync(":memory:");

  t.after(() => db.close());
  const sql = sqliteEventSql(db);
  const store = new EventStore(sql);

  store.create(EVENT_ID, raidInput(), OFFICER_ID, NOW);
  store.signup(MEMBER_A, "Member", "dps", NOW, [], undefined, {
    operation: { id: "addon:alt", digest: "a".repeat(64) },
    character: { raidId: 1, characterId: 201, seenConfirmedProposals: [] },
    updateRaidMarkers: true,
  });
  store.signup(MEMBER_B, "Other", null, NOW, [], undefined, { updateRaidMarkers: true });
  const cancelled = store.transition("cancelled", NOW);

  assert.ok("event" in cancelled);
  assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
  const pending = new EventStore(sql);

  assert.ok(pending.hasPendingSignupCharacters() && pending.hasPendingSignupObligations());
  assert.equal(countTable(db, "event_signup_receipts"), 1);
  assert.equal(countTable(db, "event_signup_member_seq"), 2);
  withPriorTables(db, () => pending.finishRemoval());
  assert.equal(countTable(db, "event_signup_character_work"), 1);
  assert.equal(countTable(db, "event_signup_obligations"), 1);
  assert.equal(countTable(db, "event_signup_member_seq"), 2);
  const reopened = new EventStore(sql);

  assert.equal(reopened.deletion(), "complete");

  for (const table of ["event_signup_receipts", "event_signup_sequence", "event_signup_member_seq", "event_signup_character_work", "event_signup_obligations"]) {
    assert.equal(countTable(db, table), 0, table);
  }

  const result = reopened.create(EVENT_ID, raidInput(), OFFICER_ID, NOW);

  assert.ok("error" in result && result.status === 410);
});

test("EventStore preserves strict prior receipt storage shapes and resumes sequence and retention after reopening with a prior-format write", t => {
  const directory = mkdtempSync(join(tmpdir(), "tiger-events-rollback-"));
  const dbPath = join(directory, "event.sqlite");

  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const opJoinA = { id: "addon:cmd-join-a", digest: "a".repeat(64) };
  const opRefuseB = { id: "addon:cmd-refuse-b", digest: "b".repeat(64) };
  const opWithdrawA = { id: "addon:cmd-withdraw-a", digest: "c".repeat(64) };
  const opWithdrawC = { id: "website:cmd-withdraw-c", digest: "d".repeat(64) };
  const opWithdrawD = { id: "reminder:cmd-withdraw-d", digest: "e".repeat(64) };
  const opWithdrawE = { id: "addon:cmd-withdraw-e", digest: "f".repeat(64) };
  const opPriorG = { id: "addon:cmd-prior-g", digest: "1".repeat(64) };
  const opJoinH = { id: "addon:cmd-join-h", digest: "2".repeat(64) };

  const firstHandle = new DatabaseSync(dbPath);

  try {
    const store = new EventStore(sqliteEventSql(firstHandle));
    const created = store.create(EVENT_ID, raidInput(true), OFFICER_ID, NOW);

    assert.ok("event" in created);

    const joinedA = store.signup(MEMBER_A, "SyntheticAlpha", "tank", NOW, [], undefined, {
      operation: opJoinA,
      character: { raidId: 1, characterId: 201, seenConfirmedProposals: [] },
      updateRaidMarkers: true,
    });

    assert.ok("event" in joinedA && joinedA.receipt?.decisionSeq === 1 && joinedA.receipt.outcome === "applied");

    const refusedB = store.signup(MEMBER_B, "SyntheticBeta", "nope", NOW, [], undefined, { operation: opRefuseB, updateRaidMarkers: true });

    assert.ok("error" in refusedB && refusedB.status === 400 && refusedB.receipt?.decisionSeq === 2 && refusedB.receipt.outcome === "refused");

    const withdrewA = store.signup(MEMBER_A, "SyntheticAlpha", null, NOW, [], undefined, { operation: opWithdrawA, source: "addon", updateRaidMarkers: true });

    assert.ok("event" in withdrewA && withdrewA.receipt?.decisionSeq === 3 && withdrewA.withdrawalOutcome === "released");

    const withdrewC = store.signup(MEMBER_C, "SyntheticGamma", null, NOW, [], undefined, { operation: opWithdrawC, source: "website", updateRaidMarkers: true });

    assert.ok("event" in withdrewC && withdrewC.receipt?.decisionSeq === 4 && withdrewC.withdrawalOutcome === "pending");

    const withdrewD = store.signup(MEMBER_D, "SyntheticDelta", null, NOW, [], undefined, { operation: opWithdrawD, source: "reminder", updateRaidMarkers: true });

    assert.ok("event" in withdrewD && withdrewD.receipt?.decisionSeq === 5 && withdrewD.withdrawalOutcome === "pending");

    const withdrewE = store.signup(MEMBER_E, "SyntheticEpsilon", null, NOW, [], undefined, { operation: opWithdrawE, source: "addon", updateRaidMarkers: true });

    assert.ok("event" in withdrewE && withdrewE.receipt?.decisionSeq === 6 && withdrewE.withdrawalOutcome === "pending");
    assert.equal(store.dischargeSignupObligation(6, false), "unchanged");

    const withdrewF = store.signup(MEMBER_F, "SyntheticZeta", null, NOW, [], undefined, { source: "chat", updateRaidMarkers: true });

    assert.ok("event" in withdrewF && withdrewF.decisionSeq === 7 && withdrewF.withdrawalOutcome === "pending");

    assert.deepEqual(
      columnNames(firstHandle, "event_signup_receipts"),
      ["member_id", "operation_id", "digest", "decision_seq", "event_version", "outcome", "changed", "payload"],
      "receipt table columns must stay compatible with prior fc03a248 queries",
    );
    assert.deepEqual(
      columnNames(firstHandle, "event_signup_sequence"),
      ["id", "last_seq"],
      "sequence table columns must stay compatible with prior fc03a248 queries",
    );

    const storedReceipts = firstHandle.prepare(
      "SELECT digest, decision_seq, event_version, outcome, changed, payload FROM event_signup_receipts ORDER BY decision_seq ASC",
    ).all();

    assert.equal(storedReceipts.length, 6);

    for (const stored of storedReceipts) {
      const receipt = Schema.decodeUnknownSync(priorReceiptSchema, strictFields)(stored);

      assert.equal(receipt.payload.includes("Synthetic"), false, "receipt payload must omit display names");

      if (receipt.outcome === "applied") {
        Schema.decodeUnknownSync(priorAppliedPayloadSchema, strictFields)(JSON.parse(receipt.payload));
      } else {
        Schema.decodeUnknownSync(priorRefusedPayloadSchema, strictFields)(JSON.parse(receipt.payload));
      }
    }

    const savedSnapshot = requireRow(firstHandle, "SELECT snapshot FROM event_state WHERE id = 1", [], snapshotSchema);

    decodeEventSnapshot(JSON.parse(savedSnapshot.snapshot));
    assert.equal(requireRow(firstHandle, "SELECT last_seq FROM event_signup_sequence WHERE id = 1", [], sequenceSchema).last_seq, 7);
    assert.equal(countTable(firstHandle, "event_signup_obligations"), 5);

    withPriorTables(firstHandle, () => {
      const joined = store.signup(MEMBER_G, "MemberG", "dps", NOW, [], undefined, { operation: opPriorG, updateRaidMarkers: true });

      assert.ok("event" in joined && joined.receipt?.decisionSeq === 8);
    });
  } finally {
    firstHandle.close();
  }

  const reopenedHandle = new DatabaseSync(dbPath);

  try {
    const tracked = trackedEventSql(reopenedHandle);
    const store = new EventStore(tracked.sql);

    tracked.reset();

    const replayA = store.signup(MEMBER_A, "SyntheticAlpha", "tank", NOW, [], undefined, { operation: opJoinA, updateRaidMarkers: true });

    assert.ok("event" in replayA && replayA.replayed === true && replayA.receipt?.decisionSeq === 1);
    assert.deepEqual(replayA.event.attendees.map(seat => seat.memberId), [MEMBER_G], "replaying an older join must not restore a withdrawn seat");

    const replayB = store.signup(MEMBER_B, "SyntheticBeta", "tank", NOW, [], undefined, { operation: opRefuseB, updateRaidMarkers: true });

    assert.ok("error" in replayB && replayB.replayed === true && replayB.status === 400 && replayB.receipt?.decisionSeq === 2);

    const replayWithdrawA = store.peekSignupReplay(MEMBER_A, opWithdrawA);
    const replayWithdrawC = store.peekSignupReplay(MEMBER_C, opWithdrawC);
    const replayWithdrawD = store.peekSignupReplay(MEMBER_D, opWithdrawD);
    const replayWithdrawE = store.peekSignupReplay(MEMBER_E, opWithdrawE);
    const replayPriorG = store.peekSignupReplay(MEMBER_G, opPriorG);

    assert.ok(replayWithdrawA !== null && "event" in replayWithdrawA && replayWithdrawA.withdrawalOutcome === "released");
    assert.ok(replayWithdrawC !== null && "event" in replayWithdrawC && replayWithdrawC.withdrawalOutcome === "pending");
    assert.ok(replayWithdrawD !== null && "event" in replayWithdrawD && replayWithdrawD.withdrawalOutcome === "pending");
    assert.ok(replayWithdrawE !== null && "event" in replayWithdrawE && replayWithdrawE.withdrawalOutcome === "unchanged");
    assert.ok(replayPriorG !== null && "event" in replayPriorG && replayPriorG.receipt?.decisionSeq === 8 && !("withdrawalOutcome" in replayPriorG));

    const conflict = store.signup(MEMBER_A, "SyntheticAlpha", "healer", NOW, [], undefined, {
      operation: { id: opJoinA.id, digest: "9".repeat(64) },
      updateRaidMarkers: true,
    });

    assert.deepEqual(conflict, { error: SIGNUP_OPERATION_CONFLICT_ERROR, status: 409, conflict: "key_conflict" });
    assert.equal(tracked.writes(), 0, "replays and conflicts after reopen must perform zero writes");

    assert.equal(store.memberDecisionSeq(MEMBER_A), 3);
    assert.equal(store.memberDecisionSeq(MEMBER_B), null);
    assert.equal(store.memberDecisionSeq(MEMBER_C), 4);
    assert.equal(store.memberDecisionSeq(MEMBER_D), 5);
    assert.equal(store.memberDecisionSeq(MEMBER_E), 6);
    assert.equal(store.memberDecisionSeq(MEMBER_F), 7);
    assert.equal(store.memberDecisionSeq(MEMBER_G), 8);

    const joinedH = store.signup(MEMBER_H, "SyntheticEta", "healer", NOW, [], undefined, { operation: opJoinH, updateRaidMarkers: true });

    assert.ok("event" in joinedH && joinedH.receipt?.decisionSeq === 9);
    assert.equal(store.memberDecisionSeq(MEMBER_H), 9);
  } finally {
    reopenedHandle.close();
  }
});

test("EventStore opens a prior schema without additive tables and replays prior applied, refused, and withdrawal receipts", () => {
  const database = new DatabaseSync(":memory:");
  const input = raidInput(true);

  const snapshot = {
    ...input,
    id: EVENT_ID,
    creatorId: OFFICER_ID,
    createdAt: NOW,
    updatedAt: NOW,
    version: 3,
    attendees: [],
  };

  database.exec("CREATE TABLE event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)");
  database.exec("CREATE TABLE event_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('pending', 'complete')))");
  database.exec("CREATE TABLE event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)");
  database.exec("CREATE TABLE event_post_attempts (job_key TEXT NOT NULL, channel_id TEXT NOT NULL, head_before_post TEXT, scan_after TEXT, scan_match_id TEXT, origin TEXT NOT NULL DEFAULT 'attempt' CHECK (origin IN ('attempt', 'legacy')), PRIMARY KEY (job_key, channel_id), CHECK (origin = 'legacy' OR channel_id <> '*'))");
  database.exec("CREATE TABLE event_signup_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), last_seq INTEGER NOT NULL CHECK (last_seq >= 0))");
  database.exec("CREATE TABLE event_signup_receipts (member_id TEXT NOT NULL, operation_id TEXT NOT NULL, digest TEXT NOT NULL, decision_seq INTEGER NOT NULL UNIQUE CHECK (decision_seq > 0), event_version INTEGER NOT NULL CHECK (event_version > 0), outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'refused')), changed INTEGER NOT NULL CHECK (changed IN (0, 1)), payload TEXT NOT NULL, PRIMARY KEY (member_id, operation_id))");
  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 3, ?)").run(JSON.stringify(snapshot), JSON.stringify(input));
  database.prepare("INSERT INTO event_signup_sequence (id, last_seq) VALUES (1, 3)").run();

  const seat = { optionId: "tank", status: "confirmed", joinedAt: NOW, sequence: 1 };
  const opJoin = { id: "addon:legacy-join", digest: "a".repeat(64) };
  const opRefuse = { id: "addon:legacy-refuse", digest: "b".repeat(64) };
  const opWithdraw = { id: "addon:legacy-withdraw", digest: "c".repeat(64) };
  const insertReceipt = database.prepare("INSERT INTO event_signup_receipts (member_id, operation_id, digest, decision_seq, event_version, outcome, changed, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");

  insertReceipt.run(MEMBER_A, opJoin.id, opJoin.digest, 1, 2, "applied", 1, JSON.stringify({ optionLabel: "Tank", unofficial: false, previous: null, after: seat }));
  insertReceipt.run(MEMBER_B, opRefuse.id, opRefuse.digest, 2, 2, "refused", 0, JSON.stringify({ error: "Choose an event option.", status: 400 }));
  insertReceipt.run(MEMBER_A, opWithdraw.id, opWithdraw.digest, 3, 3, "applied", 1, JSON.stringify({ optionLabel: null, unofficial: false, previous: seat, after: null }));

  const tracked = trackedEventSql(database);
  const store = new EventStore(tracked.sql);

  assert.equal(store.hasPendingSignupObligations(), false);
  assert.equal(store.hasPendingSignupCharacters(), false);
  assert.equal(countTable(database, "event_signup_obligations"), 0);
  assert.equal(countTable(database, "event_signup_character_work"), 0);
  assert.equal(countTable(database, "event_signup_member_seq"), 0);

  tracked.reset();

  const replayedJoin = store.peekSignupReplay(MEMBER_A, opJoin);
  const replayedRefuse = store.peekSignupReplay(MEMBER_B, opRefuse);
  const replayedWithdraw = store.peekSignupReplay(MEMBER_A, opWithdraw);

  assert.ok(replayedJoin !== null && "event" in replayedJoin && replayedJoin.receipt?.decisionSeq === 1 && !("withdrawalOutcome" in replayedJoin));
  assert.ok(replayedRefuse !== null && "error" in replayedRefuse && replayedRefuse.receipt?.decisionSeq === 2 && replayedRefuse.status === 400);
  assert.ok(replayedWithdraw !== null && "event" in replayedWithdraw && replayedWithdraw.receipt?.decisionSeq === 3 && replayedWithdraw.receipt.outcome === "applied" && replayedWithdraw.receipt.after === null && !("withdrawalOutcome" in replayedWithdraw) && !("withdrawalOutcome" in replayedWithdraw.receipt));
  assert.equal(tracked.writes(), 0);

  const next = store.signup(MEMBER_C, "MemberC", "healer", NOW, [], undefined, {
    operation: { id: "addon:after-upgrade", digest: "d".repeat(64) },
    updateRaidMarkers: true,
  });

  assert.ok("event" in next && next.receipt?.decisionSeq === 4);
  assert.equal(store.memberDecisionSeq(MEMBER_C), 4);
});

test("EventObject accepts prior wire shapes, keeps D1 sequence columns nullable, recovers pending withdrawals after reopen, and purges all tables on removal", async t => {
  const EventOwner = await loadEventOwner();
  const { database: d1Database, d1 } = openMigratedDatabase();
  const directory = mkdtempSync(join(tmpdir(), "tiger-events-rollback-obj-"));
  const dbPath = join(directory, "event.sqlite");
  const previousFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = previousFetch;
    rmSync(directory, { recursive: true, force: true });
  });

  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? "GET";

    if (method === "GET" && String(url).includes("/messages/")) return Response.json({ id: "900000000000000001" });

    if (method === "PATCH") return Response.json({ id: "900000000000000001" });

    return Response.json([]);
  };

  seedMembers(d1Database, [MEMBER_A, MEMBER_C, MEMBER_D, MEMBER_F, MEMBER_H]);
  d1Database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (204, ?, 'AltFour', 'Synthetic', 'warrior', 'fury', 'melee', 0)").run(MEMBER_H);

  const keylessDb = new DatabaseSync(":memory:");
  const keylessStore = new EventStore(sqliteEventSql(keylessDb));

  keylessStore.create(EVENT_ID, raidInput(true), OFFICER_ID, NOW);

  const keylessJoin = keylessStore.signup(MEMBER_A, "Member0", "tank", NOW);
  const keylessRefusal = keylessStore.signup(MEMBER_A, "Member0", "nope", NOW);

  assert.deepEqual(Object.keys(keylessJoin), ["event"], "keyless EventStore.signup without raid markers must keep exact legacy keys");
  assert.deepEqual(Object.keys(keylessRefusal).sort(), ["error", "status"]);

  const opJoinA = { id: "addon:wire-join-a", digest: "a".repeat(64) };
  const opWithdrawA = { id: "addon:wire-out-a", digest: "b".repeat(64) };
  const opWithdrawC = { id: "website:wire-out-c", digest: "c".repeat(64) };
  const opWithdrawD = { id: "reminder:wire-out-d", digest: "d".repeat(64) };
  const opJoinH = { id: "command:wire-join-h", digest: "e".repeat(64) };
  let raidId = 0;

  const openHandle = new DatabaseSync(dbPath);

  try {
    const tracked = trackedEventSql(openHandle);
    const store = new EventStore(tracked.sql);
    const created = store.create(EVENT_ID, raidInput(true), OFFICER_ID, NOW);

    assert.ok("event" in created);
    store.savePostRef(`event:${EVENT_ID}:card`, `${CHANNEL_ID}:900000000000000001`);
    store.applyCard(EVENT_ID, { type: "answered" });
    await run(d1, syncRaidRecord(created.event, NOW));
    raidId = requireRow(d1Database, "SELECT id FROM raids WHERE event_id = ?", [EVENT_ID], raidIdSchema).id;

    d1Database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 101, 'in', ?)").run(raidId, MEMBER_C, NOW);
    d1Database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (?, ?, 103, 'in', ?)").run(raidId, MEMBER_F, NOW);
    d1Database.prepare("INSERT INTO raid_withdrawals (raid_id, member_id, updated_at, source) VALUES (?, ?, ?, 'command')").run(raidId, MEMBER_F, "2026-11-01T18:00:00.000Z");

    const priorSignup = requireRow(d1Database, "SELECT character_id, state, event_decision_seq, character_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?", [raidId, MEMBER_C], signupProjectionSchema);

    assert.deepEqual(priorSignup, { character_id: 101, state: "in", event_decision_seq: null, character_decision_seq: null });
    assert.throws(() => d1Database.prepare("UPDATE signups SET event_decision_seq = 0 WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER_C), /CHECK/u);
    assert.throws(() => d1Database.prepare("UPDATE signups SET character_decision_seq = 0 WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER_C), /CHECK/u);
    assert.throws(() => d1Database.prepare("UPDATE raid_withdrawals SET event_decision_seq = 0 WHERE raid_id = ? AND member_id = ?").run(raidId, MEMBER_F), /CHECK/u);

    const priorOptions: SignupCallOptions = { operation: opJoinA };
    const owner = createOwner(EventOwner, tracked.sql, tracked.transactionSync, d1);

    const firstJoin = await owner.signup(MEMBER_A, "Member0", "tank", NOW, [], undefined, priorOptions);

    assert.ok("event" in firstJoin && firstJoin.replayed === false && firstJoin.receipt?.decisionSeq === 1);

    const secondJoin = await owner.signup(MEMBER_A, "Member0", "tank", NOW, [], undefined, priorOptions);

    assert.ok("event" in secondJoin && secondJoin.replayed === true && secondJoin.receipt?.decisionSeq === 1);

    const miss = await owner.signup(MEMBER_A, "Member0", "", NOW, [], undefined, {
      operation: { id: "website:missing-key", digest: "9".repeat(64) },
      replayOnly: true,
    });

    assert.deepEqual(miss, { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false });

    const withdrewA = store.signup(MEMBER_A, "Member0", null, NOW, [], undefined, { operation: opWithdrawA, source: "addon", updateRaidMarkers: true });

    assert.ok("event" in withdrewA);
    store.signup(MEMBER_C, "Member1", null, NOW, [], undefined, { operation: opWithdrawC, source: "website", updateRaidMarkers: true });
    store.signup(MEMBER_D, "Member2", null, NOW, [], undefined, { operation: opWithdrawD, source: "reminder", updateRaidMarkers: true });
    store.signup(MEMBER_F, "Member3", null, NOW, [], undefined, { source: "chat", updateRaidMarkers: true });

    const joinedH = store.signup(MEMBER_H, "Member4", "dps", NOW, [], undefined, {
      operation: opJoinH,
      character: { raidId, characterId: 204, seenConfirmedProposals: [] },
      updateRaidMarkers: true,
    });

    assert.ok("event" in joinedH && joinedH.receipt?.decisionSeq === 6);
    store.delivered(joinedH.event.version);
  } finally {
    openHandle.close();
  }

  const recoveryHandle = new DatabaseSync(dbPath);

  try {
    const tracked = trackedEventSql(recoveryHandle);
    const store = new EventStore(tracked.sql);
    const recoveryOwner = createOwner(EventOwner, tracked.sql, tracked.transactionSync, d1);

    assert.equal(store.hasPendingSignupObligations(), true);
    assert.equal(store.hasPendingSignupCharacters(), true);
    await recoveryOwner.alarm();
    assert.equal(store.hasPendingSignupObligations(), false);
    assert.equal(store.hasPendingSignupCharacters(), false);

    const projectedH = requireRow(d1Database, "SELECT character_id, state, event_decision_seq, character_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?", [raidId, MEMBER_H], signupProjectionSchema);

    assert.deepEqual(projectedH, { character_id: 204, state: "in", event_decision_seq: 6, character_decision_seq: 6 });

    for (const [memberId, expectedSource, expectedSeq] of [
      [MEMBER_A, "addon", 2],
      [MEMBER_C, "website", 3],
      [MEMBER_D, "reminder", 4],
      [MEMBER_F, "chat", 5],
    ] as const) {
      const projected = requireRow(d1Database, "SELECT character_id, state, event_decision_seq, character_decision_seq FROM signups WHERE raid_id = ? AND member_id = ?", [raidId, memberId], signupProjectionSchema);
      const evidence = requireRow(d1Database, "SELECT source, event_decision_seq FROM raid_withdrawals WHERE raid_id = ? AND member_id = ?", [raidId, memberId], withdrawalEvidenceSchema);

      assert.equal(projected.state, "out", `member ${memberId} must be marked out after alarm recovery`);
      assert.equal(projected.event_decision_seq, expectedSeq);
      assert.deepEqual(evidence, { source: expectedSource, event_decision_seq: expectedSeq });
    }

    assert.equal(selectRow(recoveryHandle, "SELECT 1 AS n FROM event_signup_obligations WHERE member_id = ?", [MEMBER_F], countSchema), undefined, "unkeyed obligation must be deleted after discharge");
    assert.equal(countTable(recoveryHandle, "event_signup_obligations"), 3, "keyed discharged obligations remain for replay");

    const replayedC = store.peekSignupReplay(MEMBER_C, opWithdrawC);

    assert.ok(replayedC !== null && "event" in replayedC && replayedC.withdrawalOutcome === "released");

    const queuedCleanup = store.signup(MEMBER_A, "Member0", "healer", NOW, [], undefined, {
      operation: { id: "command:wire-join-a-cleanup", digest: "f".repeat(64) },
      character: { raidId, characterId: 100, seenConfirmedProposals: [] },
      updateRaidMarkers: true,
    });

    assert.ok("event" in queuedCleanup && countTable(recoveryHandle, "event_signup_character_work") === 1);

    const cancelled = store.transition("cancelled", NOW);

    assert.ok("event" in cancelled);
    assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
    store.finishRemoval();

    for (const table of [
      "event_state",
      "event_posts",
      "event_post_attempts",
      "event_signup_receipts",
      "event_signup_sequence",
      "event_signup_obligations",
      "event_signup_character_work",
      "event_signup_member_seq",
    ]) {
      assert.equal(countTable(recoveryHandle, table), 0, `${table} must be empty after finishRemoval`);
    }

    assert.equal(store.deletion(), "complete");

    const recreated = store.create(EVENT_ID, raidInput(true), OFFICER_ID, NOW);

    assert.ok("error" in recreated && recreated.status === 410);
  } finally {
    recoveryHandle.close();
  }
});
