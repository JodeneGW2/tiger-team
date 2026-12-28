import { eventObjectModule } from "./event-object-fixture.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { openFixture } from "./core/addon-fixture.ts";
import { dungeonOptions, decodeEventInput, eventSnapshotFields, eventSnapshotSchema, decodeEventSnapshot, roleOptions, type EventChange, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventObjectStub } from "../src/events-object.ts";
import type { EventRepeatWriter } from "../src/events-repeat.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";

const CREATED_AT = "2026-12-15T12:00:00.000Z";

const FIXED_NOW = "2026-12-16T12:00:00.000Z";

const OFFICER = "400000000000000002";

const OTHER_MEMBER = "400000000000000012";

const RAID_CHANNEL = "300000000000000002";

const EVENTS_CHANNEL = "300000000000000004";

const LFG_CHANNEL = "300000000000000001";

const DELETING_ERROR = "This run was deleted or is being deleted. Use a new request key.";

const CONFLICT_ERROR = "This request key was already used for another event.";

const SIGNUP_TABLES = [
  "event_signup_sequence",
  "event_signup_receipts",
  "event_signup_obligations",
  "event_signup_character_work",
  "event_signup_member_seq",
] as const;

const CREATE_EVENT_STATE_SQL = "CREATE TABLE event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)";

const CREATE_EVENT_POSTS_SQL = "CREATE TABLE event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)";

const CREATE_EVENT_DELETION_SQL = "CREATE TABLE event_deletion (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('pending', 'complete')))";

const CREATE_LEGACY_ATTEMPTS_SQL = "CREATE TABLE event_post_attempts (job_key TEXT NOT NULL, channel_id TEXT NOT NULL, head_before_post TEXT, scan_after TEXT, scan_match_id TEXT, PRIMARY KEY (job_key, channel_id))";

const nameRowSchema = Schema.Struct({ name: Schema.String });

const countRowSchema = Schema.Struct({ count: Schema.Finite });

const dueRowSchema = Schema.Struct({ work_due_at: Schema.NullOr(Schema.Finite) });

const tableStateSchema = Schema.Struct({
  tables: Schema.Array(Schema.String),
  schemaSql: Schema.Array(Schema.String),
  attemptColumns: Schema.Array(Schema.String),
  counts: Schema.Record(Schema.String, Schema.Finite),
  alarm: Schema.NullOr(Schema.Finite),
  databaseSize: Schema.Finite,
});

const rpcEventBase = Schema.Struct({
  ...eventSnapshotFields,
  organizerName: Schema.optional(Schema.NullOr(Schema.String)),
  cardUnconfirmed: Schema.optional(Schema.Boolean),
});

const rpcEventSchema = rpcEventBase.pipe(
  Schema.decodeTo(
    Schema.toType(rpcEventBase),
    SchemaTransformation.transform({
      decode: value => ({ ...value, createThread: value.kind !== "general" || value.createThread }),
      encode: value => value,
    }),
  ),
);

const changeSchema = Schema.NullOr(Schema.Union([
  Schema.Struct({ event: rpcEventSchema }),
  Schema.Struct({ error: Schema.String, status: Schema.Finite }),
]));

const workerBuild = {
  bundle: true, format: "esm", platform: "browser", conditions: ["workerd", "worker", "browser"],
  target: "es2022", external: ["cloudflare:workers", "node:*"], write: false,
} satisfies import("esbuild").BuildOptions;

async function post<Parsed>(runtime: Miniflare, payload: string, schema: Schema.Decoder<Parsed, never>): Promise<Parsed> {
  const response = await runtime.dispatchFetch("http://cold.local", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  });

  if (response.status !== 200) {
    assert.fail(`unexpected HTTP status ${response.status}: ${await response.text()}`);
  }

  return Schema.decodeUnknownSync(schema)(await response.json());
}

const effectTraceSchema = Schema.Struct({
  nonSelectQueries: Schema.Array(Schema.String),
  selectCount: Schema.Finite,
  rowsWritten: Schema.Finite,
  transactionSync: Schema.Finite,
  alarmCalls: Schema.Array(Schema.String),
  kvCalls: Schema.Array(Schema.String),
  databaseSizeBefore: Schema.Finite,
  databaseSizeAfter: Schema.Finite,
});

const rpcPeekResponseSchema = Schema.Struct({
  result: changeSchema,
  d1Reads: Schema.optional(Schema.Finite),
  d1Writes: Schema.optional(Schema.Finite),
  trace: Schema.optional(effectTraceSchema),
});

interface ObservedStorage {
  readonly sql: EventSql;
  readonly transactionSync?: (<Result>(closure: () => Result) => Result) | undefined;
  setAlarm(at: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  list(): Promise<ReadonlyMap<string, string>>;
}

interface StorageCounters {
  readonly selectQueries: string[];
  readonly nonSelectQueries: string[];
  transactionSync: number;
  readonly alarmCalls: string[];
  readonly kvCalls: string[];
}

interface DbCounters {
  reads: number;
  writes: number;
}

type EventObjectInstance = Required<Pick<EventObjectStub, "create" | "peekCreate" | "read" | "signup" | "edit" | "transition" | "remove" | "wake">> & {
  alarm(): Promise<void>;
};

type EventObjectClass = new (ctx: { readonly storage: ObservedStorage }, env: {
  readonly DB: D1Database;
  readonly DISCORD_BOT_TOKEN?: string;
  readonly DISCORD_GUILD_ID?: string;
  readonly FORM_SECRET?: string;
  readonly PUBLIC_SITE_ORIGIN?: string;
}) => EventObjectInstance;

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

function generalInput(startsAt: string, endsAt: string, overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "general",
    title: "Guild Meeting",
    description: "Synthetic notes",
    startsAt,
    endsAt,
    timeZone: "UTC",
    channelId: EVENTS_CHANNEL,
    status: "published",
    capacity: null,
    options: [{ id: "attending", label: "Attend", capacity: null }],
    reminderMinutes: [30, 5],
    ...overrides,
  });
}

function legacyRaidInput(startsAt: string, endsAt: string): EventInput {
  return decodeEventInput({
    kind: "raid",
    title: "Karazhan",
    description: "Synthetic legacy raid",
    startsAt,
    endsAt,
    timeZone: "UTC",
    channelId: RAID_CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    createThread: true,
    reminderMinutes: [30],
  });
}

function dungeonInput(startsAt: string, endsAt: string): EventInput {
  return decodeEventInput({
    kind: "dungeon",
    title: "Heroic Run",
    description: "Synthetic dungeon",
    startsAt,
    endsAt,
    timeZone: "UTC",
    channelId: LFG_CHANNEL,
    status: "published",
    capacity: 5,
    options: dungeonOptions,
    createThread: true,
    reminderMinutes: [],
  });
}

function buildSnapshot(id: string, input: EventInput, creatorId: string, createdAt: string, seriesId?: string): GuildEvent {
  const base: GuildEvent = {
    ...input,
    id,
    creatorId,
    createdAt,
    updatedAt: createdAt,
    version: 1,
    attendees: [],
  };

  const snapshot = seriesId === undefined ? base : { ...base, seriesId };

  decodeEventSnapshot(snapshot);

  return snapshot;
}

function listTables(database: DatabaseSync): string[] {
  return Schema.decodeUnknownSync(Schema.Array(nameRowSchema))(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all())
    .map(row => row.name);
}

function listColumns(database: DatabaseSync, table: string): string[] {
  return Schema.decodeUnknownSync(Schema.Array(nameRowSchema))(database.prepare(`SELECT name FROM pragma_table_info('${table}')`).all())
    .map(row => row.name);
}

function tableCount(database: DatabaseSync, table: string): number {
  return Schema.decodeUnknownSync(countRowSchema)(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()).count;
}

function retainedSignups(eventId: string) {
  return [
    ["INSERT INTO event_signup_sequence (id, last_seq) VALUES (1, 1)", []],
    ["INSERT INTO event_signup_receipts (member_id, operation_id, digest, decision_seq, event_version, outcome, changed, payload) VALUES (?, 'op-1', ?, 1, 1, 'applied', 1, '{}')", [OFFICER, "a".repeat(64)]],
    ["INSERT INTO event_signup_obligations (decision_seq, kind, event_id, event_version, member_id, decided_at, had_place, joined_at, event_optional, source, status, outcome, keep_outcome) VALUES (1, 'raid_withdrawal', ?, 1, ?, ?, 1, ?, 0, 'addon', 'pending', NULL, 0)", [eventId, OFFICER, CREATED_AT, CREATED_AT]],
    ["INSERT INTO event_signup_character_work (decision_seq, event_id, event_version, raid_id, member_id, character_id, option_id, status, decided_at, seen_confirmed_proposals) VALUES (1, ?, 1, 1, ?, 201, 'dps', 'confirmed', ?, '[]')", [eventId, OFFICER, CREATED_AT]],
    ["INSERT INTO event_signup_member_seq (member_id, last_seq) VALUES (?, 1)", [OFFICER]],
  ] as const;
}

function seedLegacyPreAttempts(database: DatabaseSync, id: string, input: EventInput, priorStart: string): void {
  database.exec(CREATE_EVENT_STATE_SQL);
  database.exec(CREATE_EVENT_POSTS_SQL);
  const snapshot = buildSnapshot(id, input, OFFICER, CREATED_AT);

  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)")
    .run(JSON.stringify(snapshot), JSON.stringify(input));
  database.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)").run("quiet-first-post", "1");
  database.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)").run("event-thread", "300000000000000099");
  database.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)").run("start-seen", priorStart);
  database.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)").run(`event:${id}:card-unconfirmed`, "1");
}

function seedLegacyStateOnly(database: DatabaseSync, id: string, input: EventInput): void {
  database.exec(CREATE_EVENT_STATE_SQL);
  const snapshot = buildSnapshot(id, input, OFFICER, CREATED_AT);

  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)")
    .run(JSON.stringify(snapshot), JSON.stringify(input));
}

function seedLegacyWithoutOrigin(database: DatabaseSync, id: string, input: EventInput): void {
  database.exec(CREATE_EVENT_STATE_SQL);
  database.exec(CREATE_EVENT_POSTS_SQL);
  database.exec(CREATE_EVENT_DELETION_SQL);
  database.exec(CREATE_LEGACY_ATTEMPTS_SQL);
  const snapshot = buildSnapshot(id, input, OFFICER, CREATED_AT);

  database.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)")
    .run(JSON.stringify(snapshot), JSON.stringify(input));
  database.prepare("INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id) VALUES (?, ?, '100', NULL, NULL)")
    .run(`event:${id}:card`, input.channelId);
  database.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${id}:card-posted`);
}

function seedCompletedRemovalWithRetainedSignup(database: DatabaseSync, id: string): void {
  new EventStore(sqliteEventSql(database));
  database.exec("DROP TABLE event_edit_receipts");
  database.prepare("INSERT INTO event_deletion (id, state) VALUES (1, 'complete')").run();

  for (const [sql, values] of retainedSignups(id)) database.prepare(sql).run(...values);
}

function seedPendingRemoval(database: DatabaseSync, id: string, input: EventInput): void {
  const store = new EventStore(sqliteEventSql(database));

  assert.ok("event" in store.create(id, input, OFFICER, CREATED_AT));
  const cancelled = store.transition("cancelled", CREATED_AT);

  assert.ok("event" in cancelled);
  assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
}

function wrapDb(d1: D1Database, counters: DbCounters): D1Database {
  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapStatement(statement.bind(...values)),
    first: () => {
      counters.reads += 1;

      return statement.first();
    },
    all: () => {
      counters.reads += 1;

      return statement.all();
    },
    run: () => {
      counters.writes += 1;

      return statement.run();
    },
  });

  const wrapped: D1Database = {
    prepare: query => wrapStatement(d1.prepare(query)),
  };

  if (d1.batch !== undefined) {
    const baseBatch = d1.batch.bind(d1);

    Object.assign(wrapped, {
      batch: (statements: readonly D1PreparedStatement[]) => {
        counters.writes += 1;

        return baseBatch(statements);
      },
    });
  }

  return wrapped;
}

function createObservedStorage(database: DatabaseSync, initialAlarm: number | null = null, options: {
  readonly beforeExec?: (query: string) => void;
} = {}) {
  const baseSql = sqliteEventSql(database);
  const baseTx = baseSql.transactionSync ?? assert.fail("sqliteEventSql requires transactionSync");
  let alarm = initialAlarm;

  const counters: StorageCounters = {
    selectQueries: [],
    nonSelectQueries: [],
    transactionSync: 0,
    alarmCalls: [],
    kvCalls: [],
  };

  const sql: EventSql = {
    exec: (query, ...bindings) => {
      options.beforeExec?.(query);

      if (query.trimStart().startsWith("SELECT")) counters.selectQueries.push(query);
      else counters.nonSelectQueries.push(query);

      return baseSql.exec(query, ...bindings);
    },
    transactionSync: closure => {
      counters.transactionSync += 1;

      return baseTx(closure);
    },
  };

  const storage: ObservedStorage = {
    sql,
    transactionSync: sql.transactionSync,
    setAlarm: async at => {
      counters.alarmCalls.push(`setAlarm:${at}`);
      alarm = at;
    },
    getAlarm: async () => {
      counters.alarmCalls.push("getAlarm");

      return alarm;
    },
    deleteAlarm: async () => {
      counters.alarmCalls.push("deleteAlarm");
      alarm = null;
    },
    get: async key => {
      counters.kvCalls.push(`get:${key}`);

      return undefined;
    },
    put: async key => {
      counters.kvCalls.push(`put:${key}`);
    },
    delete: async key => {
      counters.kvCalls.push(`delete:${key}`);

      return false;
    },
    deleteAll: async () => {
      counters.kvCalls.push("deleteAll");
    },
    list: async () => {
      counters.kvCalls.push("list");

      return new Map();
    },
  };

  return { storage, counters, currentAlarm: () => alarm };
}

function assertNoStorageEffects(counters: StorageCounters, db: DbCounters, fetchCalls: number, label: string): void {
  assert.deepEqual(counters.nonSelectQueries, [], `${label}: expected zero non-SELECT SQL statements`);
  assert.equal(counters.transactionSync, 0, `${label}: expected zero transactionSync calls`);
  assert.deepEqual(counters.alarmCalls, [], `${label}: expected zero alarm calls`);
  assert.deepEqual(counters.kvCalls, [], `${label}: expected zero KV calls`);
  assert.equal(db.writes, 0, `${label}: expected zero D1 writes`);
  assert.equal(fetchCalls, 0, `${label}: expected zero fetch calls`);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function unusedD1(): D1Database {
  const fail = (): never => {
    throw new Error("unexpected D1 call");
  };

  return { prepare: fail, batch: fail };
}

test("cold EventObject.peekCreate executes zero storage writes, alarm work, or cleanup on empty, legacy, and current synthetic SQLite", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(FIXED_NOW) });
  const EventObjectCtor = await loadEventObject();
  const fixture = await openFixture();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    fixture.database.close();
  });

  globalThis.fetch = async (...args) => {
    fetchCalls += 1;

    return originalFetch(...args);
  };

  const startsAt = "2026-12-16T12:15:00.000Z";
  const endsAt = "2026-12-16T14:00:00.000Z";
  const priorStart = "2026-12-16T11:30:00.000Z";
  const raid = legacyRaidInput(startsAt, endsAt);
  const meeting = generalInput(startsAt, endsAt);
  const dungeon = dungeonInput(startsAt, endsAt);
  const seriesId = "aaaaaaaaaaaaaaaa";

  fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer One', 'officer', '[]', ?)")
    .run(OFFICER, "2026-01-01T00:00:00.000Z");

  const emptyDb = new DatabaseSync(":memory:");

  t.after(() => emptyDb.close());
  const emptyObserved = createObservedStorage(emptyDb);
  const emptyD1: DbCounters = { reads: 0, writes: 0 };
  const emptyObj = new EventObjectCtor({ storage: emptyObserved.storage }, { DB: wrapDb(fixture.d1, emptyD1) });

  assertNoStorageEffects(emptyObserved.counters, emptyD1, fetchCalls, "empty constructor");
  assert.equal(emptyObserved.counters.selectQueries.length, 0, "constructor must execute zero SQL queries");
  assert.equal(await emptyObj.peekCreate("1000000000000001", raid, OFFICER), null);
  assert.equal(emptyD1.reads, 0, "empty peekCreate must not read D1");
  assertNoStorageEffects(emptyObserved.counters, emptyD1, fetchCalls, "empty peekCreate");
  assert.deepEqual(listTables(emptyDb), [], "empty peekCreate must create no tables");

  const legacyRaidId = "1000000000000002";

  fixture.database.prepare("INSERT INTO raids (starts_at, ends_at, instance, title, size, is_optional, status, event_id) VALUES (?, ?, 'Karazhan', 'Karazhan', 10, 1, 'planned', ?)")
    .run(startsAt, endsAt, legacyRaidId);
  const legacyDb = new DatabaseSync(":memory:");

  t.after(() => legacyDb.close());
  seedLegacyPreAttempts(legacyDb, legacyRaidId, raid, priorStart);
  const legacyObserved = createObservedStorage(legacyDb);
  const legacyD1: DbCounters = { reads: 0, writes: 0 };
  const legacyObj = new EventObjectCtor({ storage: legacyObserved.storage }, { DB: wrapDb(fixture.d1, legacyD1) });
  const legacyHit = await legacyObj.peekCreate(legacyRaidId, raid, OFFICER);

  assert.ok(legacyHit !== null && "event" in legacyHit);
  assert.equal(legacyHit.event.organizerName, null, "quiet-first-post must preserve null organizerName");
  assert.equal(legacyHit.event.optional, true, "legacy raid without optional must read D1 is_optional");
  assert.equal(legacyHit.event.cardUnconfirmed, true);
  assert.equal(legacyHit.event.cardPosted, false);
  assert.equal(legacyD1.reads, 1);
  assertNoStorageEffects(legacyObserved.counters, legacyD1, fetchCalls, "legacy pre-attempts peekCreate hit");
  assert.deepEqual(listTables(legacyDb), ["event_posts", "event_state"]);

  const beforeConflictReads = legacyD1.reads;

  assert.deepEqual(await legacyObj.peekCreate(legacyRaidId, { ...raid, title: "Other" }, OFFICER), { error: CONFLICT_ERROR, status: 409 });
  assert.deepEqual(await legacyObj.peekCreate(legacyRaidId, raid, OTHER_MEMBER), { error: CONFLICT_ERROR, status: 409 });
  assert.deepEqual(await legacyObj.peekCreate(legacyRaidId, raid, OFFICER, seriesId), { error: CONFLICT_ERROR, status: 409 });
  assert.deepEqual(await legacyObj.peekCreate("1000000000000099", raid, OFFICER), { error: CONFLICT_ERROR, status: 409 });
  assert.equal(legacyD1.reads, beforeConflictReads, "conflicting peekCreate must not read D1");
  assertNoStorageEffects(legacyObserved.counters, legacyD1, fetchCalls, "legacy pre-attempts peekCreate conflict");
  assert.deepEqual(listTables(legacyDb), ["event_posts", "event_state"]);

  const legacyRead = await legacyObj.read();

  assert.ok(legacyRead !== null && legacyRead.optional === true && legacyRead.organizerName === null);
  assert.ok(listTables(legacyDb).includes("event_post_attempts"), "ordinary read must initialize missing attempt table");

  const seededAttempts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ job_key: Schema.String, origin: Schema.String })))(legacyDb.prepare("SELECT job_key, origin FROM event_post_attempts ORDER BY job_key").all());

  assert.deepEqual(seededAttempts, [
    { job_key: `event:${legacyRaidId}:moved:${priorStart}>${startsAt}`, origin: "legacy" },
    { job_key: `event:${legacyRaidId}:reminder:${startsAt}:30:*`, origin: "legacy" },
    { job_key: `event:${legacyRaidId}:unconfirmed-note:1`, origin: "legacy" },
  ]);

  const stateOnlyId = "1000000000000003";
  const stateOnlyDb = new DatabaseSync(":memory:");

  t.after(() => stateOnlyDb.close());
  seedLegacyStateOnly(stateOnlyDb, stateOnlyId, meeting);
  const stateOnlyObserved = createObservedStorage(stateOnlyDb);
  const stateOnlyD1: DbCounters = { reads: 0, writes: 0 };
  const stateOnlyObj = new EventObjectCtor({ storage: stateOnlyObserved.storage }, { DB: wrapDb(fixture.d1, stateOnlyD1) });
  const stateOnlyHit = await stateOnlyObj.peekCreate(stateOnlyId, meeting, OFFICER);

  assert.ok(stateOnlyHit !== null && "event" in stateOnlyHit);
  assert.equal(stateOnlyHit.event.cardPosted, false);
  assert.equal(stateOnlyHit.event.cardUnconfirmed, undefined);
  assert.equal(stateOnlyHit.event.organizerName, undefined);
  assert.equal(stateOnlyD1.reads, 0);
  assertNoStorageEffects(stateOnlyObserved.counters, stateOnlyD1, fetchCalls, "state-only peekCreate");
  assert.deepEqual(listTables(stateOnlyDb), ["event_state"]);

  const noOriginId = "1000000000000004";
  const noOriginDb = new DatabaseSync(":memory:");

  t.after(() => noOriginDb.close());
  seedLegacyWithoutOrigin(noOriginDb, noOriginId, meeting);
  const noOriginObserved = createObservedStorage(noOriginDb);
  const noOriginD1: DbCounters = { reads: 0, writes: 0 };
  const noOriginObj = new EventObjectCtor({ storage: noOriginObserved.storage }, { DB: wrapDb(fixture.d1, noOriginD1) });

  const noOriginHit = await noOriginObj.peekCreate(noOriginId, meeting, OFFICER);

  assert.ok(noOriginHit !== null && "event" in noOriginHit);
  assert.equal(noOriginHit.event.cardPosted, true);
  assertNoStorageEffects(noOriginObserved.counters, noOriginD1, fetchCalls, "no-origin peekCreate");
  assert.equal(listColumns(noOriginDb, "event_post_attempts").includes("origin"), false);
  assert.ok(await noOriginObj.read() !== null);
  assert.equal(listColumns(noOriginDb, "event_post_attempts").includes("origin"), true, "ordinary read must add missing origin column");

  const completedId = "1000000000000005";
  const completedDb = new DatabaseSync(":memory:");

  t.after(() => completedDb.close());
  seedCompletedRemovalWithRetainedSignup(completedDb, completedId);
  const completedObserved = createObservedStorage(completedDb);
  const completedD1: DbCounters = { reads: 0, writes: 0 };
  const completedObj = new EventObjectCtor({ storage: completedObserved.storage }, { DB: wrapDb(fixture.d1, completedD1) });

  assert.deepEqual(await completedObj.peekCreate(completedId, raid, OFFICER), { error: DELETING_ERROR, status: 410 });
  assert.equal(completedD1.reads, 0);
  assertNoStorageEffects(completedObserved.counters, completedD1, fetchCalls, "completed-removal peekCreate");

  for (const table of SIGNUP_TABLES) {
    assert.equal(tableCount(completedDb, table), 1, `cold peekCreate must not purge ${table}`);
  }

  assert.equal(await completedObj.read(), null);

  for (const table of SIGNUP_TABLES) {
    assert.equal(tableCount(completedDb, table), 0, `ordinary read must purge ${table}`);
  }

  assert.equal(tableCount(completedDb, "event_deletion"), 1);

  const pendingId = "1000000000000006";
  const pendingDb = new DatabaseSync(":memory:");

  t.after(() => pendingDb.close());
  seedPendingRemoval(pendingDb, pendingId, dungeon);
  const existingAlarm = Date.parse(FIXED_NOW) + 3_600_000;
  const pendingObserved = createObservedStorage(pendingDb, existingAlarm);
  const pendingD1: DbCounters = { reads: 0, writes: 0 };
  const pendingObj = new EventObjectCtor({ storage: pendingObserved.storage }, { DB: wrapDb(fixture.d1, pendingD1) });

  assert.deepEqual(await pendingObj.peekCreate(pendingId, dungeon, OFFICER), { error: DELETING_ERROR, status: 410 });
  assert.equal(pendingObserved.currentAlarm(), existingAlarm);
  assertNoStorageEffects(pendingObserved.counters, pendingD1, fetchCalls, "pending-removal peekCreate");
  assert.equal(tableCount(pendingDb, "event_state"), 1);

  const currentId = "1000000000000007";
  const currentDb = new DatabaseSync(":memory:");

  t.after(() => currentDb.close());
  const seededCurrent = new EventStore(sqliteEventSql(currentDb));

  assert.ok("event" in seededCurrent.create(currentId, meeting, OFFICER, CREATED_AT, seriesId));
  const currentObserved = createObservedStorage(currentDb, existingAlarm);
  const currentD1: DbCounters = { reads: 0, writes: 0 };
  const currentObj = new EventObjectCtor({ storage: currentObserved.storage }, { DB: wrapDb(fixture.d1, currentD1) });
  const currentHit = await currentObj.peekCreate(currentId, meeting, OFFICER, seriesId);

  assert.ok(currentHit !== null && "event" in currentHit && currentHit.event.seriesId === seriesId);
  assert.deepEqual(await currentObj.peekCreate(currentId, meeting, OFFICER), { error: CONFLICT_ERROR, status: 409 });
  assert.equal(currentObserved.currentAlarm(), existingAlarm);
  assert.equal(currentD1.reads, 0);
  assertNoStorageEffects(currentObserved.counters, currentD1, fetchCalls, "current peekCreate");

  const currentEmptyDb = new DatabaseSync(":memory:");

  t.after(() => currentEmptyDb.close());
  new EventStore(sqliteEventSql(currentEmptyDb));
  const currentEmptyObserved = createObservedStorage(currentEmptyDb);
  const currentEmptyD1: DbCounters = { reads: 0, writes: 0 };
  const currentEmptyObj = new EventObjectCtor({ storage: currentEmptyObserved.storage }, { DB: wrapDb(fixture.d1, currentEmptyD1) });

  assert.equal(await currentEmptyObj.peekCreate("1000000000000008", meeting, OFFICER), null);
  assertNoStorageEffects(currentEmptyObserved.counters, currentEmptyD1, fetchCalls, "current-empty peekCreate");

  const tempDir = await mkdtemp(join(tmpdir(), "tiger-event-cold-ro-"));

  t.after(() => rm(tempDir, { recursive: true, force: true }));

  for (const [label, seed, id, input, expected] of [
    ["empty-file", () => {}, "2000000000000001", meeting, "null"],
    ["legacy-file", (db: DatabaseSync) => seedLegacyPreAttempts(db, "2000000000000002", meeting, priorStart), "2000000000000002", meeting, "event"],
    ["completed-file", (db: DatabaseSync) => seedCompletedRemovalWithRetainedSignup(db, "2000000000000003"), "2000000000000003", meeting, "410"],
  ] as const) {
    const filePath = join(tempDir, `${label}.sqlite`);
    const writer = new DatabaseSync(filePath);

    seed(writer);
    writer.close();
    const digestBefore = sha256(await readFile(filePath));
    const reader = new DatabaseSync(filePath, { readOnly: true });

    try {
      const observed = createObservedStorage(reader);
      const object = new EventObjectCtor({ storage: observed.storage }, { DB: unusedD1() });
      const result: EventChange | null = await object.peekCreate(id, input, OFFICER);

      if (expected === "null") assert.equal(result, null, label);
      else if (expected === "event") assert.ok(result !== null && "event" in result, label);
      else assert.deepEqual(result, { error: DELETING_ERROR, status: 410 }, label);
      assert.deepEqual(observed.counters.nonSelectQueries, [], label);
    } finally {
      reader.close();
    }

    assert.equal(sha256(await readFile(filePath)), digestBefore, `${label}: SQLite file bytes changed`);
  }
});

test("cold EventObject keeps safe startup for idle wake, lifecycle writes, failed init recovery, and atomic signup rollback", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(FIXED_NOW) });
  const EventObjectCtor = await loadEventObject();
  const fixture = await openFixture();

  t.after(() => fixture.database.close());

  const startsAt = "2026-12-16T12:15:00.000Z";
  const endsAt = "2026-12-16T14:00:00.000Z";
  const meeting = generalInput(startsAt, endsAt, { reminderMinutes: [] });
  const dungeon = dungeonInput(startsAt, endsAt);

  const idleId = "3000000000000001";
  const idleDb = new DatabaseSync(":memory:");

  t.after(() => idleDb.close());
  const idleStore = new EventStore(sqliteEventSql(idleDb));

  assert.ok("event" in idleStore.create(idleId, meeting, OFFICER, CREATED_AT));
  const cancelled = idleStore.transition("cancelled", CREATED_AT);

  assert.ok("event" in cancelled);
  idleStore.delivered(cancelled.event.version);
  idleStore.setPostRef("start-seen", startsAt);
  fixture.database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at, ends_at, publish_at, indexed_version, work_due_at) VALUES (?, ?, ?, 'cancelled', ?, ?, NULL, ?, ?)")
    .run(idleId, meeting.channelId, startsAt, CREATED_AT, endsAt, cancelled.event.version, Date.parse(FIXED_NOW));

  const idleObserved = createObservedStorage(idleDb);
  const idleObj = new EventObjectCtor({ storage: idleObserved.storage }, { DB: fixture.d1 });

  await idleObj.wake();
  const due = Schema.decodeUnknownSync(dueRowSchema)(fixture.database.prepare("SELECT work_due_at FROM event_index WHERE id = ?").get(idleId));

  assert.equal(due.work_due_at, null, "lazy store startup must not inflate delivery effects or keep idle work due");

  const lifecycleId = "3000000000000002";
  const lifecycleDb = new DatabaseSync(":memory:");

  t.after(() => lifecycleDb.close());
  const lifecycleObserved = createObservedStorage(lifecycleDb);
  const lifecycleObj = new EventObjectCtor({ storage: lifecycleObserved.storage }, { DB: fixture.d1 });

  assert.equal(await lifecycleObj.peekCreate(lifecycleId, dungeon, OFFICER), null);
  assert.deepEqual(listTables(lifecycleDb), []);
  const created = await lifecycleObj.create(lifecycleId, dungeon, OFFICER, CREATED_AT);

  assert.ok("event" in created);
  const updated = await lifecycleObj.edit({ ...dungeon, title: "Updated Run" }, created.event.version, FIXED_NOW);

  assert.ok("event" in updated && updated.event.title === "Updated Run");
  const peekAfterEdit = await lifecycleObj.peekCreate(lifecycleId, dungeon, OFFICER);

  assert.ok(peekAfterEdit !== null && "event" in peekAfterEdit && peekAfterEdit.event.title === "Updated Run");
  const stopped = await lifecycleObj.transition("cancelled", FIXED_NOW, updated.event.version);

  assert.ok("event" in stopped);
  assert.deepEqual(await lifecycleObj.remove(stopped.event.version), { removed: true });
  const coldAfterRemoval = new EventObjectCtor({ storage: createObservedStorage(lifecycleDb).storage }, { DB: fixture.d1 });

  assert.deepEqual(await coldAfterRemoval.peekCreate(lifecycleId, dungeon, OFFICER), { error: DELETING_ERROR, status: 410 });
  assert.equal(await coldAfterRemoval.read(), null);

  const retryId = "3000000000000003";
  const retryDb = new DatabaseSync(":memory:");

  t.after(() => retryDb.close());
  let failCreateTable = true;

  const retryObserved = createObservedStorage(retryDb, null, {
    beforeExec: query => {
      if (failCreateTable && query.startsWith("CREATE TABLE")) {
        failCreateTable = false;
        throw new Error("synthetic transient startup failure");
      }
    },
  });

  const retryObj = new EventObjectCtor({ storage: retryObserved.storage }, { DB: fixture.d1 });

  await assert.rejects(() => retryObj.read(), /synthetic transient startup failure/u);
  assert.ok("event" in await retryObj.create(retryId, meeting, OFFICER, CREATED_AT));
  assert.equal((await retryObj.read())?.id, retryId);

  const rollbackId = "3000000000000004";
  const rollbackDb = new DatabaseSync(":memory:");

  t.after(() => rollbackDb.close());
  const rollbackSeed = new EventStore(sqliteEventSql(rollbackDb));

  assert.ok("event" in rollbackSeed.create(rollbackId, meeting, OFFICER, CREATED_AT));
  let failReceipt = true;

  const rollbackObserved = createObservedStorage(rollbackDb, null, {
    beforeExec: query => {
      if (failReceipt && query.includes("INSERT INTO event_signup_receipts")) {
        failReceipt = false;
        throw new Error("synthetic receipt write failure");
      }
    },
  });

  const rollbackObj = new EventObjectCtor({ storage: rollbackObserved.storage }, { DB: fixture.d1 });

  await assert.rejects(
    () => rollbackObj.signup(OTHER_MEMBER, "Member Two", "attending", FIXED_NOW, [], undefined, {
      operation: { id: "op-rollback", digest: "b".repeat(64) },
    }),
    /synthetic receipt write failure/u,
  );
  const afterRollback = await rollbackObj.read();

  assert.ok(afterRollback !== null);
  assert.deepEqual(afterRollback.attendees, [], "failed receipt write on cold owner must roll back event_state atomically");

  const directDb = new DatabaseSync(":memory:");

  t.after(() => directDb.close());
  seedCompletedRemovalWithRetainedSignup(directDb, "3000000000000005");
  const reopenedDirect = new EventStore(sqliteEventSql(directDb));

  assert.equal(reopenedDirect.deletion(), "complete");

  for (const table of SIGNUP_TABLES) {
    assert.equal(tableCount(directDb, table), 0, `direct EventStore constructor must still purge ${table}`);
  }
});

test("cold Worker RPC through main.ts EventObject performs zero storage writes, alarm work, or cleanup in Miniflare", { timeout: 60_000 }, async t => {
  const persistDir = await mkdtemp(join(tmpdir(), "tiger-event-cold-mf-"));
  const nowMs = Date.now();
  const startsAt = new Date(nowMs + 15 * 60_000).toISOString();
  const endsAt = new Date(nowMs + 135 * 60_000).toISOString();
  const priorStart = new Date(nowMs - 30 * 60_000).toISOString();
  const futureAlarm = nowMs + 3_600_000;
  const raid = legacyRaidInput(startsAt, endsAt);
  const meeting = generalInput(startsAt, endsAt);
  const dungeon = dungeonInput(startsAt, endsAt);
  const seriesId = "bbbbbbbbbbbbbbbb";

  const srcDir = fileURLToPath(new URL("../src", import.meta.url));

  const seederScript = `
    import { DurableObject } from "cloudflare:workers";
    export class EventObject extends DurableObject {
      async alarm() {}
      run(statements, alarm) {
        for (const [query, bindings] of statements) {
          this.ctx.storage.sql.exec(query, ...bindings);
        }
        if (alarm !== null) {
          return this.ctx.storage.setAlarm(alarm).then(() => this.inspect());
        }
        return this.inspect();
      }
      async inspect() {
        const sql = this.ctx.storage.sql;
        const tables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray().map(row => row.name);
        const attemptColumns = tables.includes("event_post_attempts")
          ? sql.exec("SELECT name FROM pragma_table_info('event_post_attempts')").toArray().map(row => row.name)
          : [];
        const counts = {};
        for (const table of tables) {
          counts[table] = sql.exec(\`SELECT count(*) AS count FROM "\${table}"\`).toArray()[0].count;
        }
        const schemaSql = sql.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name").toArray().map(row => \`\${row.type}:\${row.name}:\${row.sql ?? ""}\`);
        return { tables, schemaSql, attemptColumns, counts, alarm: await this.ctx.storage.getAlarm(), databaseSize: sql.databaseSize };
      }
    }
    export default {
      async fetch(request, env) {
        const body = await request.json();
        const stub = env.EVENT_OBJECT.getByName(body.id);
        if (body.action === "seed") return Response.json(await stub.run(body.statements, body.alarm));
        if (body.action === "inspect") return Response.json(await stub.inspect());
        return new Response(null, { status: 404 });
      }
    };
  `;

  const realBundled = await build({
    stdin: {
      resolveDir: srcDir,
      contents: `
        export { EventObject } from "./main.ts";
        export default {
          async fetch(request, env) {
            const body = await request.json();
            const stub = env.EVENT_OBJECT.getByName(body.id);
            if (body.action === "peekCreate") {
              const result = await stub.peekCreate(body.eventId ?? body.id, body.input, body.actor, body.seriesId);
              return Response.json({ result });
            }
            if (body.action === "read") return Response.json(await stub.read());
            if (body.action === "create") return Response.json(await stub.create(body.id, body.input, body.actor, body.now, body.seriesId, body.quiet, body.repeat));
            if (body.action === "wake") { await stub.wake(); return Response.json({ ok: true }); }
            return new Response(null, { status: 404 });
          }
        };
      `,
    },
    ...workerBuild,
  });

  const instrumentedBundled = await build({
    stdin: {
      resolveDir: srcDir,
      contents: `
        import { DurableObject } from "cloudflare:workers";
        import { EventObject as MainEventObject } from "./main.ts";
        export class EventObject extends DurableObject {
          async alarm() {}
          constructor(ctx, env) {
            super(ctx, env);
            this.rawCtx = ctx;
            this.rawEnv = env;
            this.inner = undefined;
            this.trace = {
              nonSelectQueries: [],
              selectCount: 0,
              rowsWritten: 0,
              transactionSync: 0,
              alarmCalls: [],
              kvCalls: [],
              databaseSizeBefore: ctx.storage.sql.databaseSize,
              databaseSizeAfter: ctx.storage.sql.databaseSize,
            };
          }
          ensureInner() {
            if (this.inner !== undefined) return this.inner;
            const trace = this.trace;
            const rawStorage = this.rawCtx.storage;
            const rawSql = rawStorage.sql;
            const wrappedSql = new Proxy(rawSql, {
              get(target, prop) {
                if (prop === "exec") {
                  return (query, ...bindings) => {
                    if (String(query).trimStart().startsWith("SELECT")) trace.selectCount += 1;
                    else trace.nonSelectQueries.push(String(query));
                    const cursor = target.exec(query, ...bindings);
                    trace.rowsWritten += cursor.rowsWritten ?? 0;
                    return cursor;
                  };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
            const wrappedStorage = new Proxy(rawStorage, {
              get(target, prop) {
                if (prop === "sql") return wrappedSql;
                if (prop === "kv") {
                  const rawKv = target.kv;
                  return new Proxy(rawKv, {
                    get(kvTarget, kvProp) {
                      const kvValue = Reflect.get(kvTarget, kvProp, kvTarget);
                      if (typeof kvValue !== "function") return kvValue;
                      return (...args) => {
                        trace.kvCalls.push(\`kv.\${String(kvProp)}\`);
                        return kvValue.apply(kvTarget, args);
                      };
                    },
                  });
                }
                if (prop === "transactionSync") {
                  return closure => {
                    trace.transactionSync += 1;
                    return target.transactionSync(closure);
                  };
                }
                if (prop === "setAlarm" || prop === "getAlarm" || prop === "deleteAlarm") {
                  return (...args) => {
                    trace.alarmCalls.push(String(prop));
                    return Reflect.get(target, prop, target).apply(target, args);
                  };
                }
                if (prop === "get" || prop === "put" || prop === "delete" || prop === "list" || prop === "deleteAll" || prop === "sync") {
                  return (...args) => {
                    trace.kvCalls.push(String(prop));
                    return Reflect.get(target, prop, target).apply(target, args);
                  };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
            Object.defineProperty(this.rawCtx, "storage", { value: wrappedStorage, configurable: true });
            const d1Counts = { reads: 0, writes: 0 };
            const wrapStmt = stmt => ({
              bind: (...values) => wrapStmt(stmt.bind(...values)),
              first: (...args) => { d1Counts.reads += 1; return stmt.first(...args); },
              all: (...args) => { d1Counts.reads += 1; return stmt.all(...args); },
              run: (...args) => { d1Counts.writes += 1; return stmt.run(...args); },
            });
            const wrappedEnv = {
              ...this.rawEnv,
              DB: {
                prepare: query => wrapStmt(this.rawEnv.DB.prepare(query)),
                batch: stmts => { d1Counts.writes += 1; return this.rawEnv.DB.batch(stmts); },
              },
            };
            this.d1Counts = d1Counts;
            this.rawSql = rawSql;
            this.inner = new MainEventObject(this.rawCtx, wrappedEnv);
            return this.inner;
          }
          async peekCreate(id, input, actor, seriesId) {
            const result = await this.ensureInner().peekCreate(id, input, actor, seriesId);
            this.trace.databaseSizeAfter = this.rawSql.databaseSize;
            return { result, d1Reads: this.d1Counts.reads, d1Writes: this.d1Counts.writes, trace: this.trace };
          }
        }
        export default {
          async fetch(request, env) {
            const body = await request.json();
            const stub = env.EVENT_OBJECT.getByName(body.id);
            const payload = await stub.peekCreate(body.eventId ?? body.id, body.input, body.actor, body.seriesId);
            return Response.json(payload);
          }
        };
      `,
    },
    ...workerBuild,
  });

  const realScript = realBundled.outputFiles[0]?.text ?? assert.fail("real worker failed to bundle");
  const instrumentedScript = instrumentedBundled.outputFiles[0]?.text ?? assert.fail("instrumented worker failed to bundle");
  const outboundCalls: string[] = [];

  const startRuntime = (script: string) => new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: persistDir,
    workers: [{
      name: "bot-cold-test",
      modules: [{ type: "ESModule", path: "worker.js", contents: script }],
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { EVENT_OBJECT: { className: "EventObject", useSQLite: true } },
      d1Databases: { DB: "bot-cold-db" },
      bindings: {
        FORM_SECRET: "synthetic-cold-rpc-secret",
        DISCORD_BOT_TOKEN: "synthetic-token",
        DISCORD_GUILD_ID: "200000000000000001",
        PUBLIC_SITE_ORIGIN: "https://events.example",
      },
      outboundService: async request => {
        outboundCalls.push(`${request.method} ${request.url}`);

        throw new Error(`unexpected outbound call: ${request.method} ${request.url}`);
      },
    }],
  }));

  t.after(() => rm(persistDir, { recursive: true, force: true }));

  const ids = {
    empty: "4000000000000001",
    legacyPreAttempts: "4000000000000002",
    legacyStateOnly: "4000000000000003",
    legacyNoOrigin: "4000000000000004",
    completedRetained: "4000000000000005",
    pendingAlarm: "4000000000000006",
    currentMatch: "4000000000000007",
    currentEmpty: "4000000000000008",
  } as const;

  const currentSnapshot = buildSnapshot(ids.currentMatch, meeting, OFFICER, CREATED_AT, seriesId);

  const cancelledDungeonSnapshot = decodeEventSnapshot({
    ...buildSnapshot(ids.pendingAlarm, dungeon, OFFICER, CREATED_AT),
    status: "cancelled",
    version: 2,
  });

  const schemaDb = new DatabaseSync(":memory:");
  t.after(() => schemaDb.close());
  new EventStore(sqliteEventSql(schemaDb));

  const currentSchema = schemaDb.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all()
    .map(row => [Schema.decodeUnknownSync(Schema.String)(row["sql"]), []] as const);

  assert.ok(currentSchema.some(([query]) => query.includes("event_edit_receipts")));

  const seeds: readonly { readonly id: string; readonly statements: readonly (readonly [string, readonly (string | number | null)[]])[]; readonly alarm: number | null }[] = [
    {
      id: ids.legacyPreAttempts,
      alarm: null,
      statements: [
        [CREATE_EVENT_STATE_SQL, []],
        [CREATE_EVENT_POSTS_SQL, []],
        ["INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)", [JSON.stringify(buildSnapshot(ids.legacyPreAttempts, raid, OFFICER, CREATED_AT)), JSON.stringify(raid)]],
        ["INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", ["quiet-first-post", "1"]],
        ["INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", ["event-thread", "300000000000000099"]],
        ["INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", ["start-seen", priorStart]],
        ["INSERT INTO event_posts (job_key, result_ref) VALUES (?, ?)", [`event:${ids.legacyPreAttempts}:card-unconfirmed`, "1"]],
      ],
    },
    {
      id: ids.legacyStateOnly,
      alarm: null,
      statements: [
        [CREATE_EVENT_STATE_SQL, []],
        ["INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)", [JSON.stringify(buildSnapshot(ids.legacyStateOnly, meeting, OFFICER, CREATED_AT)), JSON.stringify(meeting)]],
      ],
    },
    {
      id: ids.legacyNoOrigin,
      alarm: null,
      statements: [
        [CREATE_EVENT_STATE_SQL, []],
        [CREATE_EVENT_POSTS_SQL, []],
        [CREATE_EVENT_DELETION_SQL, []],
        [CREATE_LEGACY_ATTEMPTS_SQL, []],
        ["INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)", [JSON.stringify(buildSnapshot(ids.legacyNoOrigin, meeting, OFFICER, CREATED_AT)), JSON.stringify(meeting)]],
        ["INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id) VALUES (?, ?, '100', NULL, NULL)", [`event:${ids.legacyNoOrigin}:card`, meeting.channelId]],
        ["INSERT INTO event_posts (job_key, result_ref) VALUES (?, '1')", [`event:${ids.legacyNoOrigin}:card-posted`]],
      ],
    },
    {
      id: ids.completedRetained,
      alarm: null,
      statements: [
        ...currentSchema.filter(([query]) => !query.includes("event_edit_receipts")),
        ["INSERT INTO event_deletion (id, state) VALUES (1, 'complete')", []],
        ...retainedSignups(ids.completedRetained),
      ],
    },
    {
      id: ids.pendingAlarm,
      alarm: futureAlarm,
      statements: [
        ...currentSchema,
        ["INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 2, ?)", [JSON.stringify(cancelledDungeonSnapshot), JSON.stringify(dungeon)]],
        ["INSERT INTO event_deletion (id, state) VALUES (1, 'pending')", []],
      ],
    },
    {
      id: ids.currentMatch,
      alarm: futureAlarm,
      statements: [
        ...currentSchema,
        ["INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 1, ?)", [JSON.stringify(currentSnapshot), JSON.stringify(meeting)]],
      ],
    },
    {
      id: ids.currentEmpty,
      alarm: null,
      statements: [
        ...currentSchema,
      ],
    },
  ];

  const beforeSnapshots = new Map<string, typeof tableStateSchema.Type>();
  let emptyBaseline: typeof tableStateSchema.Type | undefined;

  const seeder = startRuntime(seederScript);

  try {
    const db = await seeder.getD1Database("DB");

    await db.exec("CREATE TABLE raids (event_id TEXT PRIMARY KEY, is_optional INTEGER); CREATE TABLE event_index (id TEXT PRIMARY KEY, channel_id TEXT, starts_at TEXT, status TEXT, created_at TEXT, ends_at TEXT, publish_at TEXT, indexed_version INTEGER, work_due_at INTEGER); CREATE TABLE event_calendar_sync (event_id TEXT);");
    await db.prepare("INSERT INTO raids (event_id, is_optional) VALUES (?, 1)").bind(ids.legacyPreAttempts).run();
    emptyBaseline = await post(seeder, JSON.stringify({ action: "inspect", id: "4000000000000000" }), tableStateSchema);

    for (const seed of seeds) {
      const state = await post(seeder, JSON.stringify({ action: "seed", id: seed.id, statements: seed.statements, alarm: seed.alarm }), tableStateSchema);

      beforeSnapshots.set(seed.id, state);
    }
  } finally {
    await seeder.dispose();
  }

  const realRuntime = startRuntime(realScript);

  try {
    const emptyRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.empty, input: raid, actor: OFFICER }), rpcPeekResponseSchema);

    assert.equal(emptyRes.result, null);

    const legacyRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.legacyPreAttempts, input: raid, actor: OFFICER }), rpcPeekResponseSchema);

    assert.ok(legacyRes.result !== null && "event" in legacyRes.result);
    assert.equal(legacyRes.result.event.organizerName, null);
    assert.equal(legacyRes.result.event.optional, true);
    assert.equal(legacyRes.result.event.cardUnconfirmed, true);

    const stateOnlyRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.legacyStateOnly, input: meeting, actor: OFFICER }), rpcPeekResponseSchema);

    assert.ok(stateOnlyRes.result !== null && "event" in stateOnlyRes.result);
    assert.equal(stateOnlyRes.result.event.cardPosted, false);

    const noOriginRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.legacyNoOrigin, input: meeting, actor: OFFICER }), rpcPeekResponseSchema);

    assert.ok(noOriginRes.result !== null && "event" in noOriginRes.result);
    assert.equal(noOriginRes.result.event.cardPosted, true);

    const completedRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.completedRetained, input: raid, actor: OFFICER }), rpcPeekResponseSchema);

    assert.deepEqual(completedRes.result, { error: DELETING_ERROR, status: 410 });

    const pendingRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.pendingAlarm, input: dungeon, actor: OFFICER }), rpcPeekResponseSchema);

    assert.deepEqual(pendingRes.result, { error: DELETING_ERROR, status: 410 });

    const currentRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.currentMatch, input: meeting, actor: OFFICER, seriesId }), rpcPeekResponseSchema);

    assert.ok(currentRes.result !== null && "event" in currentRes.result && currentRes.result.event.seriesId === seriesId);

    const conflictRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.currentMatch, input: { ...meeting, title: "Mismatch" }, actor: OFFICER, seriesId }), rpcPeekResponseSchema);

    assert.deepEqual(conflictRes.result, { error: CONFLICT_ERROR, status: 409 });

    const currentEmptyRes = await post(realRuntime, JSON.stringify({ action: "peekCreate", id: ids.currentEmpty, input: meeting, actor: OFFICER }), rpcPeekResponseSchema);

    assert.equal(currentEmptyRes.result, null);
    const d1 = await realRuntime.getD1Database("DB");

    assert.equal(Schema.decodeUnknownSync(countRowSchema)(await d1.prepare("SELECT count(*) AS count FROM raids").first()).count, 1);
    assert.equal(Schema.decodeUnknownSync(countRowSchema)(await d1.prepare("SELECT count(*) AS count FROM event_index").first()).count, 0);
  } finally {
    await realRuntime.dispose();
  }

  const inspector = startRuntime(seederScript);

  try {
    const emptyAfter = await post(inspector, JSON.stringify({ action: "inspect", id: ids.empty }), tableStateSchema);

    assert.deepEqual(emptyAfter, emptyBaseline, "empty owner must remain an uninitialized SQLite database after cold peekCreate RPC");

    for (const [id, expected] of beforeSnapshots) {
      const actual = await post(inspector, JSON.stringify({ action: "inspect", id }), tableStateSchema);

      assert.deepEqual(actual, expected, `owner ${id} storage changed during cold peekCreate RPC`);
    }
  } finally {
    await inspector.dispose();
  }

  const instrumented = startRuntime(instrumentedScript);

  try {
    for (const [label, id, input, actor, series] of [
      ["empty", ids.empty, raid, OFFICER, undefined],
      ["legacyPreAttempts", ids.legacyPreAttempts, raid, OFFICER, undefined],
      ["legacyStateOnly", ids.legacyStateOnly, meeting, OFFICER, undefined],
      ["legacyNoOrigin", ids.legacyNoOrigin, meeting, OFFICER, undefined],
      ["completedRetained", ids.completedRetained, raid, OFFICER, undefined],
      ["pendingAlarm", ids.pendingAlarm, dungeon, OFFICER, undefined],
      ["currentMatch", ids.currentMatch, meeting, OFFICER, seriesId],
      ["currentEmpty", ids.currentEmpty, meeting, OFFICER, undefined],
    ] as const) {
      const response = await post(instrumented, JSON.stringify({ action: "peekCreate", id, input, actor, seriesId: series }), rpcPeekResponseSchema);
      const trace = response.trace ?? assert.fail(`${label}: missing trace`);

      assert.equal(response.d1Writes, 0, `${label}: unexpected D1 write`);
      assert.equal(response.d1Reads, label === "legacyPreAttempts" ? 1 : 0, `${label}: unexpected D1 read count`);

      assert.ok(trace.selectCount > 0, `${label}: expected instrumentation to observe SELECT SQL`);
      assert.deepEqual(trace.nonSelectQueries, [], `${label}: unexpected non-SELECT SQL`);
      assert.equal(trace.rowsWritten, 0, `${label}: unexpected rowsWritten`);
      assert.equal(trace.transactionSync, 0, `${label}: unexpected transactionSync`);
      assert.deepEqual(trace.alarmCalls, [], `${label}: unexpected alarm call`);
      assert.deepEqual(trace.kvCalls, [], `${label}: unexpected KV call`);
      assert.equal(trace.databaseSizeAfter, trace.databaseSizeBefore, `${label}: databaseSize changed`);
    }
  } finally {
    await instrumented.dispose();
  }

  const followUp = startRuntime(realScript);

  try {
    const emptyPeek = await post(followUp, JSON.stringify({ action: "peekCreate", id: ids.empty, input: dungeon, actor: OFFICER }), rpcPeekResponseSchema);

    assert.equal(emptyPeek.result, null);
    const created = await post(followUp, JSON.stringify({ action: "create", id: ids.empty, input: dungeon, actor: OFFICER, now: CREATED_AT }), changeSchema);

    assert.ok(created !== null && "event" in created && created.event.id === ids.empty);
    const afterCreatePeek = await post(followUp, JSON.stringify({ action: "peekCreate", id: ids.empty, input: dungeon, actor: OFFICER }), rpcPeekResponseSchema);

    assert.ok(afterCreatePeek.result !== null && "event" in afterCreatePeek.result);

    assert.equal(await post(followUp, JSON.stringify({ action: "read", id: ids.completedRetained }), Schema.Null), null);
    assert.ok(await post(followUp, JSON.stringify({ action: "read", id: ids.legacyPreAttempts }), eventSnapshotSchema));
    assert.ok(await post(followUp, JSON.stringify({ action: "read", id: ids.legacyNoOrigin }), eventSnapshotSchema));
  } finally {
    await followUp.dispose();
  }

  const finalInspector = startRuntime(seederScript);

  try {
    const completedAfter = await post(finalInspector, JSON.stringify({ action: "inspect", id: ids.completedRetained }), tableStateSchema);

    for (const table of SIGNUP_TABLES) {
      assert.equal(completedAfter.counts[table], 0, `ordinary read RPC must purge ${table}`);
    }

    const legacyAfter = await post(finalInspector, JSON.stringify({ action: "inspect", id: ids.legacyPreAttempts }), tableStateSchema);

    assert.equal(legacyAfter.counts["event_post_attempts"], 3, "ordinary read RPC must seed legacy attempts");

    const noOriginAfter = await post(finalInspector, JSON.stringify({ action: "inspect", id: ids.legacyNoOrigin }), tableStateSchema);

    assert.equal(noOriginAfter.attemptColumns.includes("origin"), true, "ordinary read RPC must add origin column");
  } finally {
    await finalInspector.dispose();
  }

  assert.deepEqual(outboundCalls, []);
});

test("cold fenced EventObject.create with dismissed, expired, released, or malformed repeat writer executes zero SQLite, alarm, KV, or index effects (SQLite and Miniflare RPC)", { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(FIXED_NOW) });
  const EventObjectCtor = await loadEventObject();
  const fixture = await openFixture();

  setEventLeaseClock(fixture.database, () => Date.now());

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    fixture.database.close();
  });

  globalThis.fetch = async (...args) => {
    fetchCalls += 1;

    return originalFetch(...args);
  };

  const nowMs = Date.parse(FIXED_NOW);
  const startsAt = new Date(nowMs + 60 * 60_000).toISOString();
  const endsAt = new Date(nowMs + 120 * 60_000).toISOString();
  const meeting = generalInput(startsAt, endsAt);
  const batchId = "5000000000000001";
  const occ1 = "5000000000000002";
  const occ2 = "5000000000000003";
  const liveOwner = "lease-owner-live-0001";

  fixture.database.prepare(`INSERT INTO event_repeat_creates (
    id, creator_id, channel_id, key_digest, input_digest, input_json,
    occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
    scan_index, first_starts_at, status, reconcile_due_at, lease_owner, lease_until,
    revision, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'suu', 3, 1, 0, 0, ?, 'dismissed', NULL, NULL, NULL, 2, ?, ?)`).run(
    batchId, OFFICER, EVENTS_CHANNEL, "a".repeat(64), "b".repeat(64),
    JSON.stringify([batchId, occ1, occ2]), startsAt, FIXED_NOW, FIXED_NOW,
  );

  const dismissedDb = new DatabaseSync(":memory:");

  t.after(() => dismissedDb.close());
  const observed = createObservedStorage(dismissedDb);
  const d1Counts: DbCounters = { reads: 0, writes: 0 };
  const coldObj = new EventObjectCtor({ storage: observed.storage }, { DB: wrapDb(fixture.d1, d1Counts) });
  const writer: EventRepeatWriter = { batchId, leaseOwner: liveOwner, resumed: false };

  const dismissedRes = await coldObj.create(occ1, meeting, OFFICER, FIXED_NOW, undefined, false, writer);

  assert.ok("error" in dismissedRes && dismissedRes.status === 409);
  assert.deepEqual(observed.counters.selectQueries, [], "refused fenced create executes zero SQLite SELECT queries");
  assert.deepEqual(observed.counters.nonSelectQueries, [], "refused fenced create executes zero SQLite writes");
  assert.equal(observed.counters.transactionSync, 0);
  assert.deepEqual(observed.counters.alarmCalls, []);
  assert.deepEqual(observed.counters.kvCalls, []);
  assert.deepEqual(listTables(dismissedDb), []);
  assert.equal(Schema.decodeUnknownSync(countRowSchema)(fixture.database.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").get(occ1)).count, 0);
  assert.equal(fetchCalls, 0);

  fixture.database.prepare(`UPDATE event_repeat_creates
    SET status = 'pending', input_json = ?, reconcile_due_at = ?, lease_owner = ?, lease_until = ?, revision = revision + 1
    WHERE id = ?`).run(JSON.stringify(meeting), nowMs, liveOwner, nowMs, batchId);

  const expiredRes = await coldObj.create(occ1, meeting, OFFICER, FIXED_NOW, undefined, false, writer);

  assert.ok("error" in expiredRes && expiredRes.status === 409);
  assert.deepEqual(observed.counters.selectQueries, []);
  assert.deepEqual(listTables(dismissedDb), []);
  assert.equal(Schema.decodeUnknownSync(countRowSchema)(fixture.database.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").get(occ1)).count, 0);

  fixture.database.prepare("UPDATE event_repeat_creates SET lease_owner = NULL, lease_until = NULL WHERE id = ?").run(batchId);
  const releasedRes = await coldObj.create(occ1, meeting, OFFICER, FIXED_NOW, undefined, false, writer);
  const malformedRes = await coldObj.create(occ1, meeting, OFFICER, FIXED_NOW, undefined, false, { batchId: "bad", leaseOwner: "", resumed: false });

  assert.ok("error" in releasedRes && releasedRes.status === 409);
  assert.ok("error" in malformedRes && malformedRes.status === 400);
  assert.deepEqual(observed.counters.selectQueries, []);
  assert.deepEqual(observed.counters.nonSelectQueries, []);
  assert.deepEqual(observed.counters.alarmCalls, []);
  assert.deepEqual(observed.counters.kvCalls, []);
  assert.deepEqual(listTables(dismissedDb), []);
  assert.equal(Schema.decodeUnknownSync(countRowSchema)(fixture.database.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").get(occ1)).count, 0);

  fixture.database.prepare("UPDATE event_repeat_creates SET lease_owner = ?, lease_until = ? WHERE id = ?").run(liveOwner, nowMs + 45_000, batchId);
  const writesBeforeLive = d1Counts.writes;
  const readsBeforeLive = d1Counts.reads;
  const liveRes = await coldObj.create(occ1, meeting, OFFICER, FIXED_NOW, undefined, false, writer);

  assert.ok("event" in liveRes && liveRes.event.id === occ1, "valid live writer control commits");
  assert.equal(d1Counts.reads, readsBeforeLive, "valid owner fence uses single UPDATE ... RETURNING with zero D1 SELECTs");
  assert.equal(d1Counts.writes, writesBeforeLive + 2, "valid owner fence runs one D1 UPDATE plus one event_index write");

  t.mock.timers.reset();
  const realNowMs = Date.now();
  const realNowIso = new Date(realNowMs).toISOString();
  const mfStart = new Date(realNowMs + 60 * 60_000).toISOString();
  const mfEnd = new Date(realNowMs + 120 * 60_000).toISOString();
  const mfMeeting = generalInput(mfStart, mfEnd);
  const migration177 = readFileSync(fileURLToPath(new URL("../../../packages/core/migrations/177_event_repeat_creates.sql", import.meta.url)), "utf8");
  const srcDir = fileURLToPath(new URL("../src", import.meta.url));

  const bundled = await build({
    stdin: {
      resolveDir: srcDir,
      contents: `
        export { EventObject } from "./main.ts";
        export default {
          async fetch(request, env) {
            const body = await request.json();
            const stub = env.EVENT_OBJECT.getByName(body.id);
            if (body.action === "create") {
              return Response.json(await stub.create(body.id, body.input, body.actor, body.now, body.seriesId, body.quiet, body.repeat));
            }
            if (body.action === "peekCreate") {
              return Response.json(await stub.peekCreate(body.id, body.input, body.actor));
            }
            return new Response(null, { status: 404 });
          }
        };
      `,
    },
    ...workerBuild,
  });

  const script = bundled.outputFiles[0]?.text ?? assert.fail("failed to bundle main.ts EventObject");

  const runtime = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: "bot-repeat-fence-test",
      modules: [{ type: "ESModule", path: "worker.js", contents: script }],
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { EVENT_OBJECT: { className: "EventObject", useSQLite: true } },
      d1Databases: { DB: "bot-repeat-fence-db" },
      bindings: {
        FORM_SECRET: "synthetic-repeat-fence-secret",
        DISCORD_BOT_TOKEN: "synthetic-token",
        DISCORD_GUILD_ID: "200000000000000001",
        PUBLIC_SITE_ORIGIN: "https://events.example",
      },
    }],
  }));

  try {
    const db = await runtime.getD1Database("DB");

    await db.exec("CREATE TABLE raids (event_id TEXT PRIMARY KEY, is_optional INTEGER); CREATE TABLE event_index (id TEXT PRIMARY KEY, channel_id TEXT, starts_at TEXT, status TEXT, created_at TEXT, ends_at TEXT, publish_at TEXT, indexed_version INTEGER, work_due_at INTEGER);");
    await db.exec(migration177.replaceAll(/^--.*$/gmu, "").replaceAll(/\s+/gu, " ").trim());

    const mfBatch = "6000000000000001";
    const mfOcc1 = "6000000000000002";
    const mfOwner = "mf-lease-owner-0001";

    await db.prepare(`INSERT INTO event_repeat_creates (
      id, creator_id, channel_id, key_digest, input_digest, input_json,
      occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
      scan_index, first_starts_at, status, reconcile_due_at, lease_owner, lease_until,
      revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'su', 2, 1, 0, 0, ?, 'dismissed', NULL, NULL, NULL, 2, ?, ?)`).bind(
      mfBatch, OFFICER, EVENTS_CHANNEL, "c".repeat(64), "d".repeat(64),
      JSON.stringify([mfBatch, mfOcc1]), mfStart, realNowIso, realNowIso,
    ).run();

    const mfRepeat: EventRepeatWriter = { batchId: mfBatch, leaseOwner: mfOwner, resumed: false };

    const refusedRpc = await post(runtime, JSON.stringify({ action: "create", id: mfOcc1, input: mfMeeting, actor: OFFICER, now: realNowIso, repeat: mfRepeat }), changeSchema);

    assert.ok(refusedRpc !== null && "error" in refusedRpc && refusedRpc.status === 409, "LazyEventObject.create forwards repeat writer over workerd RPC and blocks dismissed batch");
    assert.equal(await post(runtime, JSON.stringify({ action: "peekCreate", id: mfOcc1, input: mfMeeting, actor: OFFICER }), changeSchema), null);
    assert.equal(Schema.decodeUnknownSync(countRowSchema)(await db.prepare("SELECT count(*) AS count FROM event_index WHERE id = ?").bind(mfOcc1).first()).count, 0);

    await db.prepare(`UPDATE event_repeat_creates
      SET status = 'pending', input_json = ?, reconcile_due_at = ?, lease_owner = ?, lease_until = ?, revision = revision + 1
      WHERE id = ?`).bind(JSON.stringify(mfMeeting), realNowMs + 45_000, mfOwner, realNowMs + 45_000, mfBatch).run();

    const okRpc = await post(runtime, JSON.stringify({ action: "create", id: mfOcc1, input: mfMeeting, actor: OFFICER, now: realNowIso, repeat: mfRepeat }), changeSchema);

    assert.ok(okRpc !== null && "event" in okRpc && okRpc.event.id === mfOcc1, "valid live repeat writer commits across workerd RPC");
  } finally {
    await runtime.dispose();
  }
});
