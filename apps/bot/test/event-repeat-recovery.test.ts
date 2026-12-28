import { deferred } from "./away-fixture.ts";
import { OFFICER, OFFICER_ROLE, FUTURE_START, FUTURE_END, EVENTS_CHANNEL, eventSessions, generalInput } from "./event-create-fixture.ts";
import { eventObjectModule, type StubStorage } from "./event-object-fixture.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { D1Database, D1PreparedStatement, D1Result } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { applicationDigest } from "../src/application-security.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { eventCreateOccurrenceId } from "../src/capabilities/event-create.ts";
import type { EventActor } from "../src/events-access.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import { retryEventRepeatCreate, runEventCreate } from "../src/events-create-action.ts";
import { decodeEventInput, roleOptions, type EventChange, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import {
  EVENT_REPEAT_BATCH_LIMIT,
  EVENT_REPEAT_ERROR_BACKOFF_MS,
  EVENT_REPEAT_LEASE_RENEW_STEP_MS,
  EVENT_REPEAT_OCCURRENCE_LIMIT,
  EVENT_REPEAT_RECONCILE_INTERVAL_MS,
  EVENT_REPEAT_RETENTION_MS,
  EVENT_REPEAT_WRITE_LEASE_MS,
  dismissEventRepeatCreate,
  runEventRepeatMaintenance,
  type EventRepeatWriter,
} from "../src/events-repeat.ts";
import { run, type WithDb, runPrepared } from "./run-effect.ts";
import type { EventSql } from "../src/events-store.ts";
import { handleEventApi, handleEventRequest, runEventMaintenance, type EventAppEnv } from "../src/events.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-11-02T18:00:00.000Z";

const NOW_MS = Date.parse(NOW);

const AT_START = FUTURE_START;

const AFTER_START = "2026-11-10T02:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OTHER_OFFICER = "400000000000000003";

const MEMBER = "400000000000000011";

const OWNER = "400000000000000099";

const PRIVATE_CHANNEL = "300000000000000005";

const RAID_CHANNEL = "300000000000000002";

const BOT_ROLE = "600000000000000002";

const MEMBER_ROLE = "600000000000000003";

const PRIVATE_ROLE = "600000000000000005";

const SECRET = "synthetic-event-repeat-secret-over-32-chars";

const FULL_PERMISSIONS = String([10n, 11n, 14n, 16n, 28n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const NO_THREAD_PERMISSIONS = String([10n, 11n, 14n, 16n].reduce((mask, bit) => mask | (1n << bit), 0n));

const VIEW_ONLY_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const VIEW_AND_SEND = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const repeatSummarySchema = Schema.Struct({
  id: Schema.String,
  firstEventId: Schema.String,
  creatorId: Schema.String,
  channelId: Schema.String,
  title: Schema.NullOr(Schema.String),
  firstStartsAt: Schema.String,
  repeat: Schema.NullOr(Schema.Struct({
    frequency: Schema.Literals(["daily", "weekly", "monthly"]),
    interval: Schema.Finite,
    count: Schema.Finite,
  })),
  status: Schema.Literals(["pending", "retry_required", "completed", "expired", "deleted", "conflict", "dismissed"]),
  totalCount: Schema.Finite,
  savedCount: Schema.Finite,
  missingCount: Schema.Finite,
  unknownCount: Schema.Finite,
  deletedCount: Schema.Finite,
  conflictCount: Schema.Finite,
  occurrenceIds: Schema.Array(Schema.String),
  canRetry: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const listBodySchema = Schema.Struct({ repeats: Schema.Array(repeatSummarySchema) });

const singleBodySchema = Schema.Struct({ repeat: repeatSummarySchema });

const retryBodySchema = Schema.Struct({
  event: Schema.Struct({ id: Schema.String, title: Schema.String }),
  eventIds: Schema.Array(Schema.String),
  repeat: repeatSummarySchema,
});

const rowSchema = Schema.Struct({
  id: Schema.String,
  creator_id: Schema.String,
  channel_id: Schema.String,
  key_digest: Schema.String,
  input_digest: Schema.String,
  input_json: Schema.NullOr(Schema.String),
  occurrence_ids_json: Schema.String,
  occurrence_states: Schema.String,
  total_count: Schema.Finite,
  saved_count: Schema.Finite,
  missing_count: Schema.Finite,
  scan_index: Schema.Finite,
  first_starts_at: Schema.String,
  status: Schema.String,
  reconcile_due_at: Schema.NullOr(Schema.Finite),
  lease_owner: Schema.NullOr(Schema.String),
  lease_until: Schema.NullOr(Schema.Finite),
  revision: Schema.Finite,
  created_at: Schema.String,
  updated_at: Schema.String,
});

type EventObjectInstance = Required<Pick<EventObjectStub, "create" | "peekCreate" | "read" | "signup" | "edit" | "transition" | "remove" | "wake">> & {
  alarm(): Promise<void>;
};

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: {
  readonly DB: D1Database;
}) => EventObjectInstance;

async function loadEventObject(): Promise<EventObjectClass> {
  const loaded = await eventObjectModule();

  return Schema.decodeUnknownSync(Schema.Struct({ EventObject: Schema.declare((value): value is EventObjectClass => value instanceof Function) }))(loaded).EventObject;
}

function makeActor(overrides: Partial<EventActor> = {}): EventActor {
  return {
    memberId: OFFICER,
    displayName: "Officer One",
    roles: [OFFICER_ROLE, PRIVATE_ROLE],
    canManage: true,
    canManageRosters: true,
    isOwner: false,
    ...overrides,
  };
}

function repeatInput(overrides: Partial<EventInput> = {}): EventInput {
  return generalInput({
    title: "Guild Town Hall",
    description: "Synthetic agenda",
    repeat: { frequency: "weekly", interval: 1, count: 3 },
    ...overrides,
  });
}

function raidInput(): EventInput {
  return decodeEventInput({
    kind: "raid",
    title: "Karazhan",
    description: "Synthetic raid",
    startsAt: FUTURE_START,
    endsAt: FUTURE_END,
    timeZone: "America/Chicago",
    channelId: RAID_CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    createThread: true,
    reminderMinutes: [30],
    optional: false,
  });
}

interface HarnessHooks {
  onGetByName?: ((name: string) => void) | undefined;
  onCreate?: ((id: string, input: EventInput, creatorId: string, now: string, seriesId: string | undefined, commit: () => Promise<EventChange>, repeat?: EventRepeatWriter | undefined) => Promise<EventChange>) | undefined;
  onPeek?: ((id: string, peek: () => Promise<EventChange | null>) => Promise<EventChange | null>) | undefined;
  onDbRun?: ((query: string, run: () => Promise<D1Result>, completed: boolean) => Promise<D1Result>) | undefined;
  onDbFirst?: ((query: string) => Promise<void> | void) | undefined;
  onDbAll?: ((query: string, all: () => Promise<{ readonly results: object[] }>) => Promise<{ readonly results: object[] }>) | undefined;
}

interface HarnessState {
  channelsFail: boolean | "lease";
  officerDemoted: boolean;
  hideEventsChannel: boolean;
  botCanManageThreads: boolean;
  omitPeekCreate: boolean;
}

interface HarnessCounts {
  d1Reads: number;
  d1Writes: number;
  sqlWrites: number;
  alarmWrites: number;
  discordPosts: number;
  readonly create: string[];
  readonly read: string[];
}

async function openHarness() {
  const EventObjectCtor = await loadEventObject();
  const { database, d1 } = openMigratedDatabase();

  setEventLeaseClock(database, () => Date.now());

  const persistedObjects = new Map<string, DatabaseSync>();
  let liveObjects = new Map<string, EventObjectInstance>();

  for (const [id, name, rank] of [
    [OFFICER, "Officer One", "officer"],
    [OTHER_OFFICER, "Officer Two", "officer"],
    [MEMBER, "Member One", "raider"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', '2026-01-01T00:00:00.000Z')").run(id, name, rank);
  }

  const hooks: HarnessHooks = {};

  const state: HarnessState = {
    channelsFail: false,
    officerDemoted: false,
    hideEventsChannel: false,
    botCanManageThreads: true,
    omitPeekCreate: false,
  };

  const counts: HarnessCounts = {
    d1Reads: 0,
    d1Writes: 0,
    sqlWrites: 0,
    alarmWrites: 0,
    discordPosts: 0,
    create: [],
    read: [],
  };

  const wrapStatement = (query: string, stmt: D1PreparedStatement, completed = false): D1PreparedStatement => ({
    bind: (...values) => wrapStatement(query, stmt.bind(...values), values[0] === "completed"),
    first: async () => {
      counts.d1Reads += 1;

      if (hooks.onDbFirst !== undefined) await hooks.onDbFirst(query);

      return stmt.first();
    },
    all: <T extends object>() => {
      counts.d1Reads += 1;
      const runAll = () => stmt.all<T>();

      if (hooks.onDbAll === undefined) return runAll();

      // SAFETY: test hook preserves or returns object rows parsed by Zod inside callers.
      return hooks.onDbAll(query, runAll) as Promise<{ readonly results: T[] }>;
    },
    run: () => {
      counts.d1Writes += 1;
      const run = () => stmt.run();

      return hooks.onDbRun === undefined ? run() : hooks.onDbRun(query, run, completed);
    },
  });

  const trackedDb: D1Database = { prepare: query => wrapStatement(query, d1.prepare(query)) };

  const getInstance = (name: string): EventObjectInstance => {
    const existing = liveObjects.get(name);

    if (existing !== undefined) return existing;
    let objDb = persistedObjects.get(name);

    if (objDb === undefined) {
      objDb = new DatabaseSync(":memory:");
      persistedObjects.set(name, objDb);
    }

    const baseSql = sqliteEventSql(objDb);
    const baseTx = baseSql.transactionSync ?? assert.fail("sqliteEventSql requires transactionSync");
    let alarm: number | null = null;

    const trackedSql: EventSql = {
      exec: (query, ...bindings) => {
        if (!query.trimStart().startsWith("SELECT")) counts.sqlWrites += 1;

        return baseSql.exec(query, ...bindings);
      },
      transactionSync: closure => {
        counts.sqlWrites += 1;

        return baseTx(closure);
      },
    };

    const storage: StubStorage = {
      sql: trackedSql,
      transactionSync: baseTx,
      setAlarm: async at => { counts.alarmWrites += 1; alarm = at; },
      getAlarm: async () => alarm,
      deleteAlarm: async () => { counts.alarmWrites += 1; alarm = null; },
    };

    const instance = new EventObjectCtor({ storage }, { DB: trackedDb });

    liveObjects.set(name, instance);

    return instance;
  };

  const objects: EventNamespace = {
    getByName(name): EventObjectStub {
      hooks.onGetByName?.(name);

      const base: EventObjectStub = {
        create: (id, input, creatorId, now, seriesId, quiet, repeat): Promise<EventChange> => {
          counts.create.push(id);
          const commit = () => getInstance(name).create(id, input, creatorId, now, seriesId, quiet, repeat);

          return hooks.onCreate === undefined ? commit() : hooks.onCreate(id, input, creatorId, now, seriesId, commit, repeat);
        },
        read: (forRemoval): Promise<GuildEvent | null> => {
          counts.read.push(name);

          return getInstance(name).read(forRemoval);
        },
        signup: (...args) => getInstance(name).signup(...args),
        edit: (...args) => getInstance(name).edit(...args),
        transition: (...args) => getInstance(name).transition(...args),
        remove: expectedVersion => getInstance(name).remove(expectedVersion),
        wake: () => getInstance(name).wake(),
      };

      if (state.omitPeekCreate) return base;

      return {
        ...base,
        peekCreate: (id, input, creatorId, seriesId) => {
          const peek = () => getInstance(name).peekCreate(id, input, creatorId, seriesId);

          return hooks.onPeek === undefined ? peek() : hooks.onPeek(id, peek);
        },
      };
    },
  };

  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";

    if (method === "POST") counts.discordPosts += 1;

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: OWNER });

    if (path.endsWith(`/members/${OFFICER}`)) {
      return Response.json({ user: { id: OFFICER, username: "Officer One" }, roles: state.officerDemoted ? [MEMBER_ROLE] : [OFFICER_ROLE, PRIVATE_ROLE] });
    }

    if (path.endsWith(`/members/${OTHER_OFFICER}`)) {
      return Response.json({ user: { id: OTHER_OFFICER, username: "Officer Two" }, roles: [OFFICER_ROLE] });
    }

    if (path.endsWith(`/members/${MEMBER}`)) {
      return Response.json({ user: { id: MEMBER, username: "Member One" }, roles: [MEMBER_ROLE] });
    }

    if (path.endsWith("/users/@me")) return Response.json({ id: BOT });

    if (path.endsWith(`/members/${BOT}`)) return Response.json({ user: { id: BOT, username: "Bot" }, roles: [BOT_ROLE, PRIVATE_ROLE] });

    if (path.endsWith("/roles")) {
      return Response.json([
        { id: GUILD, name: "@everyone", permissions: VIEW_ONLY_PERMISSIONS, position: 0, managed: false },
        { id: MEMBER_ROLE, name: "Member", permissions: VIEW_ONLY_PERMISSIONS, position: 2, managed: false },
        { id: PRIVATE_ROLE, name: "Secret", permissions: "0", position: 3, managed: false },
        { id: OFFICER_ROLE, name: "Officer", permissions: FULL_PERMISSIONS, position: 5, managed: false },
        { id: BOT_ROLE, name: "Bot", permissions: state.botCanManageThreads ? FULL_PERMISSIONS : NO_THREAD_PERMISSIONS, position: 10, managed: false },
      ]);
    }

    if (path.endsWith("/channels")) {
      if (state.channelsFail === "lease") throw new LeaseLost("lease lost");

      if (state.channelsFail) throw new Error("channels unavailable");

      const channels = [
        { id: RAID_CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] },
        {
          id: PRIVATE_CHANNEL,
          guild_id: GUILD,
          name: "secret-events",
          type: 0,
          permission_overwrites: [
            { id: GUILD, type: 0, allow: "0", deny: VIEW_AND_SEND },
            { id: PRIVATE_ROLE, type: 0, allow: VIEW_AND_SEND, deny: "0" },
          ],
        },
      ];

      if (!state.hideEventsChannel) {
        channels.push({ id: EVENTS_CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] });
      }

      return Response.json(channels);
    }

    throw new Error(`Unexpected Discord path: ${method} ${path}`);
  };

  const env: WithDb<EventAppEnv> = {
    DB: trackedDb,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client",
    DISCORD_BOT_TOKEN: "synthetic-bot",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_ACTIVITY_MODE: "ready",
    EVENT_OBJECT: objects,
    ASSETS: { async fetch() { throw new Error("unused"); } },
  };

  const restart = () => { liveObjects = new Map(); };

  const snapshotWrites = () => ({
    d1Writes: counts.d1Writes,
    sqlWrites: counts.sqlWrites,
    alarmWrites: counts.alarmWrites,
    discordPosts: counts.discordPosts,
    create: counts.create.length,
    read: counts.read.length,
  });

  const createRepeat = (key: string, input = repeatInput(), now = NOW) =>
    run(env, runEventCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
      memberId: OFFICER, verifiedMember: makeActor(), input, key, source: "website", now, requireOfficer: true,
    }));

  const interruptRepeat = async (target: string, key: string, input = repeatInput()) => {
    hooks.onCreate = (id, _i, _c, _n, _s, commit) => (id === target ? Promise.reject(new Error("stop")) : commit());

    try {
      await createRepeat(key, input);
    } finally {
      hooks.onCreate = undefined;
    }
  };

  const retryRepeat = (batchId: string, source: "website" | "activity", now: string) =>
    run(env, retryEventRepeatCreate(env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), {
      memberId: OFFICER, verifiedMember: makeActor(), batchId, source, now,
    }));

  const request = (req: Request, actor: EventActor, surface: "website" | "activity", now: string) =>
    run(env, handleEventApi(req, env, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), now, { actor, csrfToken: "ok", surface }));

  const pauseSecondConfirmation = () => {
    const paused = deferred();
    const resume = deferred();
    let confirmations = 0;

    hooks.onDbRun = async (query, run) => {
      const result = await run();

      if (query.includes("RETURNING lease_until, first_starts_at")) {
        confirmations += 1;

        if (confirmations === 2) {
          paused.resolve();
          await resume.promise;
        }
      }

      return result;
    };

    return { paused, resume };
  };

  const tableCount = (id: string) => Number(
    persistedObjects.get(id)?.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()?.["n"] ?? 0,
  );

  const indexCount = (id: string) => Number(
    database.prepare("SELECT COUNT(*) AS n FROM event_index WHERE id = ?").get(id)?.["n"] ?? 0,
  );

  const readRow = (id: string) => {
    const raw = database.prepare("SELECT * FROM event_repeat_creates WHERE id = ?").get(id);

    return raw === undefined ? null : Schema.decodeUnknownSync(rowSchema)(raw);
  };

  const close = () => {
    for (const db of persistedObjects.values()) db.close();
    database.close();
  };

  return {
    database,
    env,
    objects,
    transport,
    persistedObjects,
    hooks,
    state,
    counts,
    getInstance,
    restart,
    snapshotWrites,
    readRow,
    tableCount,
    indexCount,
    pauseSecondConfirmation,
    createRepeat,
    interruptRepeat,
    retryRepeat,
    request,
    ...eventSessions(database, SECRET),
    close,
  };
}

test("interrupted finite repeat (1 of 3) stays discoverable after restart without the prior key and recovers original IDs", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const lostKey = "lost-repeat-key-secret-0001";
  const id0 = await eventCreateOccurrenceId(OFFICER, lostKey, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, lostKey, 1);
  const id2 = await eventCreateOccurrenceId(OFFICER, lostKey, 2);
  const input = repeatInput();

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === id1) throw new Error("Synthetic process interruption after first occurrence.");

    return commit();
  };

  const first = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    input,
    key: lostKey,
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(first.kind, "partial_commit");
  assert.equal(h.persistedObjects.has(id0), true, "first occurrence survived");
  assert.equal(h.persistedObjects.has(id1), false, "second occurrence was not created");

  h.database.prepare("UPDATE event_index SET work_due_at = NULL WHERE id = ?").run(id0);
  h.restart();
  h.hooks.onCreate = undefined;

  const beforeMaint = h.snapshotWrites();

  await run(h.env, runEventMaintenance(h.env, NOW, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit())));
  assert.equal(h.counts.create.length, beforeMaint.create, "maintenance must never auto-create missing occurrences");
  assert.equal(h.counts.read.length, beforeMaint.read, "maintenance must not call cold read");
  assert.equal(h.counts.sqlWrites, beforeMaint.sqlWrites, "maintenance must not write cold event SQLite");
  assert.equal(h.counts.alarmWrites, beforeMaint.alarmWrites, "maintenance must not arm alarms");
  assert.equal(h.counts.discordPosts, 0, "maintenance must not publish to Discord");

  const rawRow = h.readRow(id0);

  assert.ok(rawRow !== null, "durable repeat row exists");
  assert.equal(JSON.stringify(rawRow).includes(lostKey), false, "raw idempotency key is never stored");
  assert.equal(rawRow.status, "retry_required");
  assert.equal(rawRow.saved_count, 1);
  assert.equal(rawRow.missing_count, 2);

  const beforeList = h.snapshotWrites();

  const listRes = await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, {
    actor: makeActor(),
    csrfToken: "ok",
    surface: "website",
  }));

  assert.equal(listRes.status, 200);
  assert.deepEqual(h.snapshotWrites(), beforeList, "listing repeats performs zero writes");
  const listText = await listRes.text();

  assert.equal(listText.includes(lostKey), false, "raw idempotency key is never returned");
  const listBody = Schema.decodeUnknownSync(listBodySchema)(JSON.parse(listText));

  assert.equal(listBody.repeats.length, 1);
  const item = listBody.repeats[0] ?? assert.fail("expected repeat item");

  assert.equal(item.id, id0);
  assert.equal(item.status, "retry_required");
  assert.equal(item.savedCount, 1);
  assert.equal(item.missingCount, 2);
  assert.equal(item.unknownCount, 0);
  assert.equal(item.canRetry, true);
  assert.equal(item.title, "Guild Town Hall");
  assert.deepEqual(item.occurrenceIds, [id0, id1, id2]);

  const session = await h.createActivitySession(OFFICER);

  const retryRes = await runPrepared(h.env, prepareActivityRequest(new Request(`https://${BOT}.discordsays.com/activity/events/api/events/repeats/${item.id}/retry`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session.token}`,
      Origin: `https://${BOT}.discordsays.com`,
      "X-CSRF-Token": session.csrf,
    },
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.ok(retryRes !== null);
  assert.equal(retryRes.status, 201);
  const retryBody = Schema.decodeUnknownSync(retryBodySchema)(await retryRes.json());

  assert.equal(retryBody.event.id, id0);
  assert.deepEqual(retryBody.eventIds, [id0, id1, id2]);
  assert.equal(retryBody.repeat.status, "completed");
  assert.equal(retryBody.repeat.savedCount, 3);
  assert.equal(retryBody.repeat.missingCount, 0);
  assert.equal(retryBody.repeat.title, null, "title clears once input_json is cleared on completion");
  assert.equal(h.persistedObjects.size, 3, "no duplicate event objects created");

  const completedRow = h.readRow(id0);

  assert.equal(completedRow?.status, "completed");
  assert.equal(completedRow?.input_json, null, "input_json cleared on terminal state");
  assert.equal(completedRow?.reconcile_due_at, null);

  const beforeAgain = h.snapshotWrites();

  const againRes = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${item.id}/retry`, { method: "POST" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, {
    actor: makeActor(),
    csrfToken: "ok",
    surface: "website",
  }));

  assert.equal(againRes.status, 200);
  assert.equal(Schema.decodeUnknownSync(singleBodySchema)(await againRes.json()).repeat.status, "completed");
  assert.deepEqual(h.snapshotWrites(), beforeAgain);
});

test("process crash on 0-of-3, lost reply after commit, final D1 update failure, edited occurrence 0, and keyed retry", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const zeroKey = "zero-of-three-key-0001";
  const z0 = await eventCreateOccurrenceId(OFFICER, zeroKey, 0);

  h.hooks.onCreate = async () => { throw new Error("timeout before commit"); };

  const zeroRes = await h.createRepeat(zeroKey);

  assert.equal(zeroRes.kind, "unknown_commit");
  h.hooks.onCreate = undefined;
  await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));
  const zRow = h.readRow(z0);

  assert.equal(zRow?.status, "retry_required");
  assert.equal(zRow?.saved_count, 0);
  assert.equal(zRow?.missing_count, 3);

  const lostReplyKey = "lost-reply-key-000001";
  const l0 = await eventCreateOccurrenceId(OFFICER, lostReplyKey, 0);
  const l1 = await eventCreateOccurrenceId(OFFICER, lostReplyKey, 1);

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const res = await commit();

    if (id === l1) throw new Error("reply lost after commit");

    return res;
  };

  await h.createRepeat(lostReplyKey);
  h.hooks.onCreate = undefined;
  const edited = await h.getInstance(l0).edit(repeatInput({ title: "Edited Town Hall" }), 1, NOW);

  assert.ok("event" in edited);
  const afterLostReply = new Date(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS).toISOString();

  assert.equal(h.readRow(l0)?.lease_until, Date.parse(afterLostReply));
  await run(h.env.DB, runEventRepeatMaintenance(h.objects, afterLostReply));
  const lRow = h.readRow(l0);

  assert.equal(lRow?.saved_count, 2, "reconciliation counts edited occurrence 0 and committed-but-unconfirmed occurrence 1");
  assert.equal(lRow?.missing_count, 1);

  const keyedFinish = await h.createRepeat(lostReplyKey, repeatInput(), afterLostReply);

  assert.equal(keyedFinish.kind, "applied");
  assert.equal(h.readRow(l0)?.status, "completed");
  assert.equal(h.readRow(l0)?.input_json, null);

  const finalFailKey = "final-d1-fail-key-001";
  const f0 = await eventCreateOccurrenceId(OFFICER, finalFailKey, 0);

  h.hooks.onDbRun = (query, run, completed) => {
    if (query.includes("SET status = ?") && completed) throw new Error("D1 hiccup after all 3 saved");

    return run();
  };

  const finalRes = await h.createRepeat(finalFailKey);

  assert.equal(finalRes.kind, "applied");
  assert.equal(h.readRow(f0)?.status, "pending");
  h.hooks.onDbRun = undefined;

  await run(h.env.DB, runEventRepeatMaintenance(h.objects, AFTER_START));
  assert.equal(h.readRow(f0)?.status, "completed", "all 3 saved must complete even when reconciled post-start");
  assert.equal(h.readRow(f0)?.input_json, null);
});

test("expiry at first start, L3 unknown stays distinct, and zero cold post-start writes", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "expire-repeat-key-001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);

  await h.interruptRepeat(id1, key);
  h.restart();

  const before = h.snapshotWrites();
  const openRes = await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), AT_START, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(Schema.decodeUnknownSync(listBodySchema)(await openRes.json()).repeats.length, 0);

  const allRes = await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats?scope=all"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), AT_START, { actor: makeActor(), csrfToken: "ok", surface: "website" }));
  const allBody = Schema.decodeUnknownSync(listBodySchema)(await allRes.json());

  assert.equal(allBody.repeats[0]?.status, "expired");
  assert.equal(allBody.repeats[0]?.canRetry, false);

  const retryPast = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}/retry`, { method: "POST" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), AT_START, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(retryPast.status, 400);
  assert.deepEqual(h.snapshotWrites(), before, "post-start GET and retry perform zero writes");

  h.hooks.onPeek = async (id, peek) => {
    if (id === id1) throw new Error("DO temporarily unreachable");

    return peek();
  };

  await run(h.env.DB, runEventRepeatMaintenance(h.objects, AT_START));
  const unknownRow = h.readRow(id0);

  assert.equal(unknownRow?.status, "retry_required");
  assert.equal(unknownRow?.reconcile_due_at, Date.parse(AT_START) + EVENT_REPEAT_ERROR_BACKOFF_MS);
  assert.ok(unknownRow?.input_json !== null);

  h.hooks.onPeek = undefined;
  const beforeExpire = h.snapshotWrites();
  const laterIso = new Date(Date.parse(AT_START) + EVENT_REPEAT_ERROR_BACKOFF_MS).toISOString();

  await run(h.env.DB, runEventRepeatMaintenance(h.objects, laterIso));
  assert.equal(h.counts.create.length, beforeExpire.create);
  assert.equal(h.counts.sqlWrites, beforeExpire.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeExpire.alarmWrites);

  const expiredRow = h.readRow(id0);

  assert.equal(expiredRow?.status, "expired");
  assert.equal(expiredRow?.saved_count, 1);
  assert.equal(expiredRow?.missing_count, 2);
  assert.equal(expiredRow?.input_json, null);
  assert.equal(expiredRow?.reconcile_due_at, null);
  assert.equal(h.persistedObjects.has(id1), true);
  assert.equal(h.persistedObjects.get(id1)?.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()?.["n"], 0, "cold DO has zero tables initialized");

  const beforeRetryExpired = h.snapshotWrites();
  const retryExpired = await h.retryRepeat(id0, "website", laterIso);

  assert.equal(retryExpired.kind, "refused");
  assert.equal(retryExpired.status, 400);
  assert.deepEqual(h.snapshotWrites(), beforeRetryExpired);
});

test("bounded maintenance limits batches and occurrences per pass, isolates errors, skips missing peekCreate, and prunes old terminal rows", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const ids: string[] = [];

  for (let i = 0; i < EVENT_REPEAT_BATCH_LIMIT + 2; i += 1) {
    const key = `bound-batch-key-000${i}`;
    const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
    const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);

    ids.push(id0);
    await h.interruptRepeat(id1, key);
  }

  const pass1 = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  assert.equal(pass1.scannedBatches, EVENT_REPEAT_BATCH_LIMIT);
  assert.equal(pass1.peekedOccurrences, EVENT_REPEAT_BATCH_LIMIT * 3);

  const pass2 = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  assert.equal(pass2.scannedBatches, 2);
  assert.equal(pass2.peekedOccurrences, 6);

  const longKey = "long-repeat-key-00001";
  const long0 = await eventCreateOccurrenceId(OFFICER, longKey, 0);
  const long1 = await eventCreateOccurrenceId(OFFICER, longKey, 1);

  await h.interruptRepeat(long1, longKey, repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 12 } }));

  const longPass1 = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  assert.equal(longPass1.scannedBatches, 1);
  assert.equal(longPass1.peekedOccurrences, EVENT_REPEAT_OCCURRENCE_LIMIT);
  assert.equal(h.readRow(long0)?.scan_index, EVENT_REPEAT_OCCURRENCE_LIMIT);

  const longPass2 = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  assert.equal(longPass2.scannedBatches, 1);
  assert.equal(longPass2.peekedOccurrences, 12 - EVENT_REPEAT_OCCURRENCE_LIMIT);
  assert.equal(h.readRow(long0)?.scan_index, 0);
  assert.equal(h.readRow(long0)?.saved_count, 1);
  assert.equal(h.readRow(long0)?.missing_count, 11);
  assert.equal(h.readRow(long0)?.reconcile_due_at, NOW_MS + EVENT_REPEAT_RECONCILE_INTERVAL_MS);

  h.state.omitPeekCreate = true;
  const readsBefore = h.counts.read.length;
  const afterInterval = new Date(NOW_MS + EVENT_REPEAT_RECONCILE_INTERVAL_MS).toISOString();

  await run(h.env.DB, runEventRepeatMaintenance(h.objects, afterInterval));
  assert.equal(h.counts.read.length, readsBefore, "never fall back to stub.read when peekCreate is absent");
  h.state.omitPeekCreate = false;

  const firstId = ids[0] ?? assert.fail("missing first batch id");
  const secondId = ids[1] ?? assert.fail("missing second batch id");

  h.database.prepare("UPDATE event_repeat_creates SET reconcile_due_at = ? WHERE id IN (?, ?)").run(NOW_MS, firstId, secondId);
  h.hooks.onPeek = async (id, peek) => {
    if (id === firstId) throw new Error("first batch down");

    return peek();
  };

  await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));
  assert.equal(h.readRow(firstId)?.reconcile_due_at, NOW_MS + EVENT_REPEAT_ERROR_BACKOFF_MS);
  assert.equal(h.readRow(secondId)?.reconcile_due_at, NOW_MS + EVENT_REPEAT_RECONCILE_INTERVAL_MS);
  h.hooks.onPeek = undefined;

  const oldIso = new Date(NOW_MS - EVENT_REPEAT_RETENTION_MS - 1000).toISOString();

  await run(h.env.DB, dismissEventRepeatCreate(firstId, NOW));
  await run(h.env.DB, dismissEventRepeatCreate(secondId, NOW));
  h.database.prepare("UPDATE event_repeat_creates SET updated_at = ? WHERE id = ?").run(oldIso, firstId);
  const pruned = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  assert.equal(pruned.prunedRows, 1);
  assert.equal(h.readRow(firstId), null);
  assert.equal(h.readRow(secondId)?.status, "dismissed");
});

test("key conflicts, 64-bit id collision, pre-migration hijack protection, deletion tombstones, and dismissal", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "conflict-check-key-001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);

  await h.interruptRepeat(id1, key);

  const beforeMismatch = h.counts.create.length;
  const mismatch = await h.createRepeat(key, repeatInput({ title: "Different" }));

  assert.equal(mismatch.kind, "refused");
  assert.equal(mismatch.decision.status, 409);
  assert.equal(mismatch.decision.reason, "key_conflict");
  assert.equal(h.counts.create.length, beforeMismatch);

  assert.equal((await h.createRepeat(key)).kind, "applied");
  assert.equal(h.readRow(id0)?.input_json, null);
  const mismatchAfter = await h.createRepeat(key, repeatInput({ title: "Different" }));

  assert.equal(mismatchAfter.kind, "refused");
  assert.equal(mismatchAfter.decision.status, 409);
  assert.equal(mismatchAfter.decision.reason, "key_conflict");

  const collisionKey = "collision-key-0000001";
  const col0 = await eventCreateOccurrenceId(OFFICER, collisionKey, 0);
  const col1 = await eventCreateOccurrenceId(OFFICER, collisionKey, 1);

  h.database.prepare(`INSERT INTO event_repeat_creates (
    id, creator_id, channel_id, key_digest, input_digest, input_json,
    occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
    scan_index, first_starts_at, status, reconcile_due_at, revision, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'uu', 2, 0, 0, 0, ?, 'pending', ?, 1, ?, ?)`).run(
    col0, OFFICER, EVENTS_CHANNEL, "f".repeat(64), "e".repeat(64), JSON.stringify(repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } })),
    JSON.stringify([col0, col1]), FUTURE_START, NOW_MS, NOW, NOW,
  );

  const colRes = await h.createRepeat(collisionKey, repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }));

  assert.equal(colRes.kind, "refused");
  assert.equal(colRes.decision.status, 409);

  const idx0ConflictKey = "idx0-conflict-key-001";
  const c0 = await eventCreateOccurrenceId(OFFICER, idx0ConflictKey, 0);

  h.hooks.onCreate = async () => ({ error: "This request key was already used for another event.", status: 409 });
  const c0Res = await h.createRepeat(idx0ConflictKey);

  assert.equal(c0Res.kind, "refused");
  assert.equal(h.readRow(c0), null, "bogus index-0 conflict leaves no orphan row");
  h.hooks.onCreate = undefined;

  const legacyKey = "legacy-hijack-key-001";
  const leg0 = await eventCreateOccurrenceId(OFFICER, legacyKey, 0);
  const leg1 = await eventCreateOccurrenceId(OFFICER, legacyKey, 1);
  const legInput = repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } });

  await h.getInstance(leg0).create(leg0, legInput, OFFICER, NOW);
  h.database.prepare(`INSERT INTO event_repeat_creates (
    id, creator_id, channel_id, key_digest, input_digest, input_json,
    occurrence_ids_json, occurrence_states, total_count, saved_count, missing_count,
    scan_index, first_starts_at, status, reconcile_due_at, revision, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'uu', 2, 0, 0, 0, ?, 'pending', ?, 1, ?, ?)`).run(
    leg0, OFFICER, EVENTS_CHANNEL, await applicationDigest(`event-repeat-key:${OFFICER}:${legacyKey}`), "d".repeat(64),
    JSON.stringify(repeatInput({ title: "Hijack", repeat: { frequency: "weekly", interval: 1, count: 2 } })),
    JSON.stringify([leg0, leg1]), FUTURE_START, NOW_MS, NOW, NOW,
  );
  const recoveredLegacy = await h.createRepeat(legacyKey, legInput);

  assert.equal(recoveredLegacy.kind, "applied");
  assert.equal(h.readRow(leg0)?.status, "completed");

  const delKey = "deleted-repeat-key-01";
  const d0 = await eventCreateOccurrenceId(OFFICER, delKey, 0);
  const d1 = await eventCreateOccurrenceId(OFFICER, delKey, 1);
  const d2 = await eventCreateOccurrenceId(OFFICER, delKey, 2);

  await h.interruptRepeat(d1, delKey);

  h.hooks.onPeek = async (id, peek) => (id === d1 ? { error: "This run was deleted or is being deleted. Use a new request key.", status: 410 } : peek());
  await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));
  h.hooks.onPeek = undefined;

  assert.equal(h.readRow(d0)?.status, "deleted");
  assert.equal(h.readRow(d0)?.input_json, null);
  const retryDeleted = await h.retryRepeat(d0, "website", NOW);

  assert.equal(retryDeleted.kind, "refused");
  assert.equal(retryDeleted.status, 410);
  assert.equal(h.persistedObjects.has(d2), false);

  const disKey = "dismiss-repeat-key-01";
  const x0 = await eventCreateOccurrenceId(OFFICER, disKey, 0);
  const x1 = await eventCreateOccurrenceId(OFFICER, disKey, 1);

  await h.interruptRepeat(x1, disKey);

  const delRes1 = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${x0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(delRes1.status, 200);
  assert.equal(h.readRow(x0)?.status, "dismissed");
  assert.equal(h.readRow(x0)?.input_json, null);

  const delRes2 = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${x0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(delRes2.status, 200);
  assert.equal((await h.retryRepeat(x0, "website", NOW)).kind, "refused");

  const lateKeyed = await h.createRepeat(disKey);

  assert.equal(lateKeyed.kind, "refused");
  assert.equal(lateKeyed.decision.status, 409);
  assert.equal(lateKeyed.decision.reason, "conflict");
  assert.ok(await h.getInstance(x0).read() !== null, "dismissal preserves already-created occurrence 0");

  const delCompleted = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(delCompleted.status, 409);
});

test("concurrent retries, concurrent maintenance CAS fence, and concurrent dismissal", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "concurrent-repeat-001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
  const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

  await h.interruptRepeat(id1, key);

  const peekPaused = deferred();
  const resumePeek = deferred();

  h.hooks.onPeek = async (id, peek) => {
    if (id === id1) {
      peekPaused.resolve();
      await resumePeek.promise;
    }

    return peek();
  };

  const maintPromise = run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  await peekPaused.promise;

  const outcomes = await Promise.all([
    h.retryRepeat(id0, "website", NOW),
    h.retryRepeat(id0, "activity", NOW),
    h.createRepeat(key),
  ]);

  const appliedCount = outcomes.filter(item => item.kind === "applied").length;

  assert.ok(appliedCount >= 1, "at least one concurrent writer acquires the lease and finishes");

  for (const item of outcomes) {
    if (item.kind === "applied" || item.kind === "already_completed") continue;
    assert.equal(item.kind, "refused", "losers under the exclusive lease are refused without partial writes");
    const status = "status" in item ? item.status : item.decision.status;
    const reason = "reason" in item ? item.reason : item.decision.reason;

    assert.equal(status, 409);
    assert.equal(reason, "conflict");
  }

  assert.equal(h.persistedObjects.size, 3);
  assert.equal(h.readRow(id0)?.status, "completed");
  assert.equal(h.readRow(id0)?.lease_owner, null);
  assert.equal(h.readRow(id0)?.lease_until, null);

  assert.equal((await h.retryRepeat(id0, "website", NOW)).kind, "already_completed");
  assert.equal((await h.createRepeat(key)).kind, "applied");

  resumePeek.resolve();
  await maintPromise;
  h.hooks.onPeek = undefined;
  assert.equal(h.readRow(id0)?.status, "completed");
  assert.equal(h.readRow(id0)?.input_json, null);
  assert.equal(h.persistedObjects.has(id2), true);

  const raceKey = "dismiss-race-key-0001";
  const r0 = await eventCreateOccurrenceId(OFFICER, raceKey, 0);
  const r1 = await eventCreateOccurrenceId(OFFICER, raceKey, 1);

  await h.interruptRepeat(r1, raceKey);

  let firstReads = 0;

  h.hooks.onDbFirst = async query => {
    if (query.includes("FROM event_repeat_creates")) {
      firstReads += 1;

      if (firstReads === 1) await run(h.env.DB, dismissEventRepeatCreate(r0, NOW));
    }
  };

  const createsBefore = h.counts.create.length;
  const raceRetry = await h.retryRepeat(r0, "website", NOW);

  h.hooks.onDbFirst = undefined;
  assert.equal(raceRetry.kind, "refused");
  assert.equal(raceRetry.status, 409);
  assert.equal(h.counts.create.length, createsBefore);
});

test("access control, channel visibility, settings loss, website session routing, and LeaseLost propagation", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const pubKey = "access-public-key-001";
  const pub0 = await eventCreateOccurrenceId(OFFICER, pubKey, 0);
  const pub1 = await eventCreateOccurrenceId(OFFICER, pubKey, 1);

  await h.interruptRepeat(pub1, pubKey, repeatInput({ createThread: true }));

  const privKey = "access-private-key-01";
  const priv0 = await eventCreateOccurrenceId(OFFICER, privKey, 0);
  const priv1 = await eventCreateOccurrenceId(OFFICER, privKey, 1);

  await h.interruptRepeat(priv1, privKey, repeatInput({ channelId: PRIVATE_CHANNEL }));

  const memberActor = makeActor({ memberId: MEMBER, roles: [MEMBER_ROLE], canManage: false });

  assert.equal((await h.request(new Request("https://tiger.test/events/api/events/repeats"), memberActor, "website", NOW)).status, 403);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${pub0}`), memberActor, "website", NOW)).status, 403);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${pub0}/retry`, { method: "POST" }), memberActor, "website", NOW)).status, 403);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${pub0}`, { method: "DELETE" }), memberActor, "website", NOW)).status, 403);

  h.state.officerDemoted = true;
  const demoted = await run(h.env, retryEventRepeatCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, batchId: pub0, source: "website", now: NOW }));

  assert.equal(demoted.kind, "refused");
  assert.equal(demoted.status, 403);
  h.state.officerDemoted = false;

  const otherActor = makeActor({ memberId: OTHER_OFFICER, roles: [OFFICER_ROLE] });
  const otherList = Schema.decodeUnknownSync(listBodySchema)(await (await h.request(new Request("https://tiger.test/events/api/events/repeats"), otherActor, "website", NOW)).json());

  assert.deepEqual(otherList.repeats.map(item => [item.id, item.canRetry]), [[pub0, false]]);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${pub0}/retry`, { method: "POST" }), otherActor, "website", NOW)).status, 403);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${priv0}`), otherActor, "website", NOW)).status, 404);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${priv0}/retry`, { method: "POST" }), otherActor, "website", NOW)).status, 404);
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${priv0}`, { method: "DELETE" }), otherActor, "website", NOW)).status, 404);

  h.state.hideEventsChannel = true;
  assert.equal((await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${pub0}`), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 403);
  assert.equal((await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${pub0}/retry`, { method: "POST" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 403);
  h.state.hideEventsChannel = false;

  h.state.botCanManageThreads = false;
  const createsBefore = h.counts.create.length;
  const noThreads = await h.retryRepeat(pub0, "website", NOW);

  assert.equal(noThreads.kind, "refused");
  assert.equal(noThreads.status, 403);
  assert.equal(h.counts.create.length, createsBefore);
  h.state.botCanManageThreads = true;

  assert.equal((await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats?scope=bogus"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 400);
  assert.equal((await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats", { method: "POST" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 405);
  assert.equal((await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats/not-hex"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 404);

  h.state.channelsFail = true;
  assert.equal((await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).status, 503);
  h.state.channelsFail = "lease";
  await assert.rejects(h.retryRepeat(pub0, "website", NOW), LeaseLost);
  h.state.channelsFail = false;

  const webSession = await h.createWebSession(OFFICER);

  const webRes = await run(h.env, handleEventRequest(new Request(`https://tiger.test/events/api/events/repeats/${pub0}`, {
    headers: { Cookie: `tt_event_session=${webSession.token}` },
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.ok(webRes !== null);
  assert.equal(webRes.status, 200);
  assert.equal(Schema.decodeUnknownSync(singleBodySchema)(await webRes.json()).repeat.id, pub0);

  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${pub0}`, { method: "DELETE" }), otherActor, "website", NOW)).status, 200);
});

test("single events, weekly raids, invalid DST repeats, D1 outages, index-0 lookup failures, and old saves stay untouched", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const countRows = () => Number(h.database.prepare("SELECT COUNT(*) AS n FROM event_repeat_creates").get()?.["n"]);

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: repeatInput({ repeat: null }), key: "single-only-key-0001", source: "website", now: NOW, requireOfficer: true }))).kind, "applied");
  assert.equal(countRows(), 0);

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: raidInput(), key: "weekly-only-key-0001", source: "website", now: NOW, requireOfficer: false, weekly: { until: "2026-12-01" } }))).kind, "applied");
  assert.equal(countRows(), 0);

  const dstRes = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    input: repeatInput({ startsAt: "2027-03-13T08:30:00.000Z", endsAt: "2027-03-13T09:00:00.000Z", repeat: { frequency: "daily", interval: 1, count: 2 } }),
    key: "dst-invalid-key-0001",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(dstRes.kind, "refused");
  assert.equal(countRows(), 0);

  const createsBeforeD1 = h.counts.create.length;

  h.hooks.onDbRun = (query, run) => {
    if (query.includes("INSERT OR IGNORE INTO event_repeat_creates")) throw new Error("D1 down");

    return run();
  };

  const d1Down = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: repeatInput(), key: "d1-down-repeat-00001", source: "website", now: NOW, requireOfficer: true }));

  assert.equal(d1Down.kind, "unavailable_evidence");
  assert.equal(h.counts.create.length, createsBeforeD1);
  h.hooks.onDbRun = undefined;

  h.hooks.onGetByName = () => { throw new Error("lookup boom"); };

  const lookupDown = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: repeatInput(), key: "lookup-down-repeat-1", source: "website", now: NOW, requireOfficer: true }));

  assert.equal(lookupDown.kind, "unavailable_evidence");
  assert.equal(countRows(), 0);
  h.hooks.onGetByName = undefined;

  const oldKey = "old-save-repeat-0001";
  const old0 = await eventCreateOccurrenceId(OFFICER, oldKey, 0);

  const oldInput = decodeEventInput({
    kind: "general",
    title: "Legacy Repeat",
    description: "",
    startsAt: "2026-11-09T19:00:00-06:00",
    endsAt: "2026-11-09T21:00:00-06:00",
    timeZone: "America/Chicago",
    channelId: EVENTS_CHANNEL,
    status: "published",
    capacity: null,
    options: [{ id: "attending", label: "Attend", capacity: null }],
    reminderMinutes: [15],
    repeat: { frequency: "weekly", interval: 1, count: 2 },
  });

  await h.getInstance(old0).create(old0, oldInput, OFFICER, NOW);
  assert.equal(countRows(), 0);

  const beforeOldPost = h.snapshotWrites();
  const oldPost = await h.createRepeat(oldKey, oldInput, AFTER_START);

  assert.equal(oldPost.kind, "partial_commit");
  assert.deepEqual(h.snapshotWrites(), beforeOldPost, "post-start check of old save writes nothing");

  const oldFinish = await h.createRepeat(oldKey, oldInput);

  assert.equal(oldFinish.kind, "applied");
  assert.equal(oldFinish.decision.eventIds[0], old0);
  assert.equal(h.readRow(old0)?.status, "completed");

  const secretKey = "tamper-secret-key-9999";
  const t0 = await eventCreateOccurrenceId(OFFICER, secretKey, 0);
  const t1 = await eventCreateOccurrenceId(OFFICER, secretKey, 1);

  await h.interruptRepeat(t1, secretKey);
  h.database.prepare("UPDATE event_repeat_creates SET input_json = ? WHERE id = ?").run(JSON.stringify(repeatInput({ title: "Tampered" })), t0);

  const warnings: string[] = [];

  t.mock.method(console, "warn", (...args: readonly unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });

  const beforeTamper = h.counts.create.length;
  const tampered = await h.retryRepeat(t0, "website", NOW);

  assert.equal(tampered.kind, "unavailable_evidence");
  assert.equal(h.counts.create.length, beforeTamper);
  await run(h.env.DB, runEventRepeatMaintenance(h.objects, new Date(NOW_MS + EVENT_REPEAT_RECONCILE_INTERVAL_MS).toISOString()));
  assert.equal(warnings.length > 0, true);
  assert.equal(warnings.some(line => line.includes(secretKey) || line.includes("Tampered")), false, "warning logs omit raw keys and titles");
});

for (const mode of ["resume", "keyed"] as const) {
  test(`paused ${mode} writer of a 1-of-3 repeat cannot finish with missing events created in dismissed state`, async t => {
    const h = await openHarness();

    t.after(() => h.close());
    t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

    const key = `admitted-dismiss-${mode}-01`;
    const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
    const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
    const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

    await h.interruptRepeat(id1, key);
    assert.equal(h.persistedObjects.size, 1);

    const paused = deferred();
    const resume = deferred();

    h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
      if (id === id0) {
        paused.resolve();
        await resume.promise;
      }

      return commit();
    };

    const writerPromise = mode === "resume"
      ? h.retryRepeat(id0, "website", NOW)
      : h.createRepeat(key);

    await paused.promise;
    const delRes = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    resume.resolve();
    const outcome = await writerPromise;

    assert.equal(delRes.status, 409, `${mode}: DELETE must be refused while an admitted writer holds a live lease`);
    assert.equal(outcome.kind, "applied", `${mode}: active writer finishes after DELETE is refused`);
    assert.equal(h.readRow(id0)?.status, "completed", `${mode}: completed batch is never left dismissed`);
    assert.equal(h.readRow(id0)?.lease_owner, null);
    assert.equal(h.persistedObjects.has(id1), true);
    assert.equal(h.persistedObjects.has(id2), true);
  });
}

for (const mode of ["initial", "resume", "keyed"] as const) {
  test(`writer paused after admission (${mode}) blocks DELETE before expiry and stops closed after expiry + DELETE`, async t => {
    const h = await openHarness();

    t.after(() => h.close());
    t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

    const key = `post-admit-fence-${mode}-01`;
    const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
    const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
    const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

    if (mode !== "initial") {
      await h.interruptRepeat(id1, key);
    }

    const paused = deferred();
    const resume = deferred();
    let armed = true;

    h.hooks.onDbRun = async (query, run) => {
      const result = await run();

      const isAdmission = mode === "initial"
        ? query.includes("INSERT OR IGNORE INTO event_repeat_creates")
        : query.includes("SET lease_owner = ?");

      if (armed && isAdmission && result.meta.changes === 1) {
        armed = false;
        paused.resolve();
        await resume.promise;
      }

      return result;
    };

    const createsBefore = h.counts.create.length;

    const writerPromise = mode === "resume"
      ? h.retryRepeat(id0, "website", NOW)
      : h.createRepeat(key);

    await paused.promise;
    const earlyDelete = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    assert.equal(earlyDelete.status, 409, `${mode}: DELETE refused while lease is live`);
    assert.ok(h.readRow(id0)?.lease_owner !== null);

    const expiredIso = new Date(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS).toISOString();
    const expiredDelete = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), expiredIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    assert.equal(expiredDelete.status, 200, `${mode}: DELETE succeeds once lease expires`);
    assert.equal(h.readRow(id0)?.status, "dismissed");
    assert.equal(h.readRow(id0)?.lease_owner, null);

    h.hooks.onDbRun = undefined;
    resume.resolve();
    const outcome = await writerPromise;

    assert.equal(outcome.kind, "refused", `${mode}: resumed writer stops closed after dismissal`);
    assert.equal("status" in outcome ? outcome.status : outcome.decision.status, 409);
    assert.equal("reason" in outcome ? outcome.reason : outcome.decision.reason, "conflict");
    assert.equal(h.counts.create.length, createsBefore, `${mode}: zero occurrence create calls after dismissal`);
    assert.equal(h.readRow(id0)?.status, "dismissed", `${mode}: dismissed row is preserved`);
    assert.equal(h.persistedObjects.has(id0), mode !== "initial");
    assert.equal(h.persistedObjects.has(id1), false);
    assert.equal(h.persistedObjects.has(id2), false);
  });
}

for (const mode of ["resume", "keyed"] as const) {
  test(`writer paused between occurrence 0 and 1 (${mode}) stops closed after lease expiry + DELETE`, async t => {
    const h = await openHarness();

    t.after(() => h.close());
    t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

    const key = `mid-loop-fence-${mode}-001`;
    const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
    const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
    const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

    await h.interruptRepeat(id1, key);

    const paused = deferred();
    const resume = deferred();

    h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
      const result = await commit();

      if (id === id0) {
        paused.resolve();
        await resume.promise;
      }

      return result;
    };

    const writerPromise = mode === "resume"
      ? h.retryRepeat(id0, "website", NOW)
      : h.createRepeat(key);

    await paused.promise;
    const earlyDelete = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    assert.equal(earlyDelete.status, 409);

    const expiredIso = new Date(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS).toISOString();
    const expiredDelete = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), expiredIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    assert.equal(expiredDelete.status, 200);
    h.hooks.onCreate = undefined;
    resume.resolve();
    const outcome = await writerPromise;

    assert.equal(outcome.kind, "partial_commit");
    assert.equal(outcome.decision.failedIndex, 1);
    assert.equal(outcome.decision.failureKind, "refused");
    assert.equal(outcome.decision.refusalStatus, 409);
    assert.equal(outcome.decision.refusalReason, "conflict");
    assert.equal(h.persistedObjects.has(id0), true);
    assert.equal(h.persistedObjects.has(id1), false);
    assert.equal(h.persistedObjects.has(id2), false);
    assert.equal(h.readRow(id0)?.status, "dismissed");
  });
}

test("crashed writer lease blocks concurrent access until expiry, skips maintenance, fences zombies, and respects authorization", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "crash-lease-key-0001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
  const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

  h.hooks.onCreate = (id, _i, _c, _n, _s, commit) => (id === id1 ? Promise.reject(new LeaseLost("worker crashed")) : commit());
  await assert.rejects(
    h.createRepeat(key),
    LeaseLost,
  );
  h.hooks.onCreate = undefined;

  const crashedRow = h.readRow(id0);

  assert.equal(crashedRow?.status, "pending");
  assert.ok(crashedRow?.lease_owner !== null);
  assert.equal(crashedRow?.lease_until, NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS);

  const midIso = new Date(NOW_MS + 10_000).toISOString();
  const createsBefore = h.counts.create.length;

  const blockedRetry = await h.retryRepeat(id0, "website", midIso);
  const blockedKeyed = await h.createRepeat(key, repeatInput(), midIso);
  const blockedDelete = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), midIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(blockedRetry.kind, "refused");
  assert.equal(blockedRetry.status, 409);
  assert.equal(blockedKeyed.kind, "refused");
  assert.equal(blockedKeyed.decision.status, 409);
  assert.equal(blockedDelete.status, 409);
  assert.equal(h.counts.create.length, createsBefore);

  const listWhileLeased = Schema.decodeUnknownSync(listBodySchema)(await (await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), midIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).json());

  assert.equal(listWhileLeased.repeats[0]?.canRetry, false);
  const otherActor = makeActor({ memberId: OTHER_OFFICER, roles: [OFFICER_ROLE] });

  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${id0}/retry`, { method: "POST" }), otherActor, "website", midIso)).status, 403);
  assert.equal((await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), midIso, { actor: makeActor({ memberId: MEMBER, roles: [MEMBER_ROLE], canManage: false }), csrfToken: "ok", surface: "website" }))).status, 403);

  const privKey = "crash-private-key-01";
  const priv0 = await eventCreateOccurrenceId(OFFICER, privKey, 0);
  const priv1 = await eventCreateOccurrenceId(OFFICER, privKey, 1);

  h.hooks.onCreate = (id, _i, _c, _n, _s, commit) => (id === priv1 ? Promise.reject(new LeaseLost("worker crashed")) : commit());
  await assert.rejects(
    h.createRepeat(privKey, repeatInput({ channelId: PRIVATE_CHANNEL })),
    LeaseLost,
  );
  h.hooks.onCreate = undefined;
  assert.equal((await h.request(new Request(`https://tiger.test/events/api/events/repeats/${priv0}`, { method: "DELETE" }), otherActor, "website", midIso)).status, 404, "private leased batch returns 404, not 409, to another officer");
  h.database.prepare("DELETE FROM event_repeat_creates WHERE id = ?").run(priv0);

  h.database.prepare("UPDATE event_repeat_creates SET reconcile_due_at = ? WHERE id = ?").run(NOW_MS, id0);
  const skippedMaint = await run(h.env.DB, runEventRepeatMaintenance(h.objects, midIso));

  assert.equal(skippedMaint.scannedBatches, 0);
  assert.equal(skippedMaint.peekedOccurrences, 0);

  const expiredIso = new Date(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS).toISOString();
  const listExpired = Schema.decodeUnknownSync(listBodySchema)(await (await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events/repeats"), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), expiredIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).json());

  assert.equal(listExpired.repeats[0]?.canRetry, true);
  const recoveredMaint = await run(h.env.DB, runEventRepeatMaintenance(h.objects, expiredIso));

  assert.equal(recoveredMaint.scannedBatches, 1);
  assert.equal(recoveredMaint.peekedOccurrences, 3);
  assert.equal(h.readRow(id0)?.status, "retry_required");
  assert.equal(h.readRow(id0)?.lease_owner, null);
  assert.equal(h.readRow(id0)?.saved_count, 1);
  assert.equal(h.readRow(id0)?.missing_count, 2);

  const zombiePaused = deferred();
  const zombieResume = deferred();
  const winnerPaused = deferred();
  const winnerResume = deferred();
  let callsOnId0 = 0;

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const result = await commit();

    if (id === id0) {
      callsOnId0 += 1;

      if (callsOnId0 === 1) {
        zombiePaused.resolve();
        await zombieResume.promise;
      } else if (callsOnId0 === 2) {
        winnerPaused.resolve();
        await winnerResume.promise;
      }
    }

    return result;
  };

  const zombiePromise = h.retryRepeat(id0, "website", expiredIso);

  await zombiePaused.promise;
  const takeoverIso = new Date(NOW_MS + 2 * EVENT_REPEAT_WRITE_LEASE_MS).toISOString();
  const winnerPromise = h.retryRepeat(id0, "activity", takeoverIso);

  await winnerPaused.promise;
  const winnerLease = h.readRow(id0)?.lease_owner;

  assert.ok(winnerLease !== null);
  const createsBeforeZombieResume = h.counts.create.length;

  zombieResume.resolve();
  const zombieOutcome = await zombiePromise;

  assert.equal(zombieOutcome.kind, "partial_commit");
  assert.equal(zombieOutcome.decision.refusalStatus, 409);
  assert.equal(h.readRow(id0)?.lease_owner, winnerLease, "zombie writer cannot release winner lease");
  assert.equal(h.counts.create.length, createsBeforeZombieResume, "zombie writer emits zero create calls");
  assert.equal(h.persistedObjects.get(id1)?.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()?.["n"], 0, "id1 stays uninitialized while winner pauses");

  h.hooks.onCreate = undefined;
  winnerResume.resolve();
  const winnerOutcome = await winnerPromise;

  assert.equal(winnerOutcome.kind, "applied");
  assert.equal(h.readRow(id0)?.status, "completed");
  assert.equal(h.readRow(id0)?.lease_owner, null);
  assert.equal(h.persistedObjects.has(id2), true);

  const d1Key = "confirm-d1-down-0001";
  const c0 = await eventCreateOccurrenceId(OFFICER, d1Key, 0);

  h.hooks.onDbRun = (query, run) => {
    if (query.includes("SET lease_until = CASE")) throw new Error("D1 fence unavailable");

    return run();
  };

  const fenceDown = await h.createRepeat(d1Key);

  h.hooks.onDbRun = undefined;
  assert.equal(fenceDown.kind, "unavailable_evidence");
  assert.equal(h.persistedObjects.has(c0), false);

  const conflictKey = "conflict-leased-key-1";
  const k0 = await eventCreateOccurrenceId(OFFICER, conflictKey, 0);
  const k1 = await eventCreateOccurrenceId(OFFICER, conflictKey, 1);

  h.hooks.onCreate = (id, _i, _c, _n, _s, commit) => (
    id === k1 ? Promise.resolve({ error: "This request key was already used for another event.", status: 409 }) : commit()
  );
  await h.createRepeat(conflictKey, repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }));
  assert.equal(h.readRow(k0)?.status, "conflict");
  assert.equal(h.readRow(k0)?.lease_owner, null);

  const conflictPaused = deferred();
  const conflictResume = deferred();

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    if (id === k1) {
      conflictPaused.resolve();
      await conflictResume.promise;

      return { error: "This request key was already used for another event.", status: 409 };
    }

    return commit();
  };

  const conflictRetry = h.createRepeat(conflictKey, repeatInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }));

  await conflictPaused.promise;
  const oldIso = new Date(NOW_MS - EVENT_REPEAT_RETENTION_MS - 1_000).toISOString();

  h.database.prepare("UPDATE event_repeat_creates SET updated_at = ? WHERE id = ?").run(oldIso, k0);
  assert.equal((await run(h.env.DB, dismissEventRepeatCreate(k0, NOW))).kind, "in_progress");
  assert.equal((await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW))).prunedRows, 0, "live-leased terminal row is not pruned");
  conflictResume.resolve();
  await conflictRetry;
  h.hooks.onCreate = undefined;
  assert.equal(h.readRow(k0)?.lease_owner, null);
  assert.equal((await run(h.env.DB, dismissEventRepeatCreate(k0, NOW))).kind, "dismissed");
});

for (const stage of ["dispatch", "owner"] as const) {
  test(`a delayed ${stage} renewal cannot revive an expired lease when SQL runs`, async t => {
    const h = await openHarness();

    t.after(() => h.close());
    t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });
    const key = `delayed-sql-${stage}`;
    const first = await eventCreateOccurrenceId(OFFICER, key, 0);
    const second = await eventCreateOccurrenceId(OFFICER, key, 1);
    let delayed = false;

    h.hooks.onCreate = async (id, _input, _creator, _now, _series, commit) => {
      if (stage === "owner" && id === second) t.mock.timers.setTime(NOW_MS + 20_000);
      const result = await commit();

      if (stage === "dispatch" && id === first) t.mock.timers.setTime(NOW_MS + 20_000);

      return result;
    };

    h.hooks.onDbRun = async (query, run) => {
      if (Date.now() === NOW_MS + 20_000 && query.includes("SET lease_until = CASE")) {
        delayed = true;
        t.mock.timers.setTime(NOW_MS + 46_000);
      }

      return run();
    };

    const result = await h.createRepeat(key);

    assert.ok(delayed);
    assert.equal(result.kind, "partial_commit");
    assert.equal(result.decision.failedIndex, 1);
    assert.equal(result.decision.refusalStatus, 409);
    assert.equal(h.database.prepare("SELECT COUNT(*) AS n FROM event_index WHERE id = ?").get(second)?.["n"], 0);
  });
}

test("mid-loop lease renewal extends lease, own expiry preserves retry_required, and first_starts_at expiry stops closed", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const renewKey = "renew-lease-key-0001";
  const r0 = await eventCreateOccurrenceId(OFFICER, renewKey, 0);
  const r1 = await eventCreateOccurrenceId(OFFICER, renewKey, 1);
  const renewPaused = deferred();
  const renewResume = deferred();

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const result = await commit();

    if (id === r0) {
      t.mock.timers.setTime(NOW_MS + EVENT_REPEAT_LEASE_RENEW_STEP_MS + 5_000);
    }

    if (id === r1) {
      renewPaused.resolve();
      await renewResume.promise;
    }

    return result;
  };

  const renewPromise = h.createRepeat(renewKey);

  await renewPaused.promise;
  const expectedExtended = NOW_MS + EVENT_REPEAT_LEASE_RENEW_STEP_MS + 5_000 + EVENT_REPEAT_WRITE_LEASE_MS;

  assert.equal(h.readRow(r0)?.lease_until, expectedExtended);
  const pastOriginalIso = new Date(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS + 5_000).toISOString();

  assert.equal((await run(h.env.DB, dismissEventRepeatCreate(r0, pastOriginalIso))).kind, "in_progress");
  h.hooks.onCreate = undefined;
  renewResume.resolve();
  assert.equal((await renewPromise).kind, "applied");

  t.mock.timers.setTime(NOW_MS);
  const ownKey = "own-expiry-key-00001";
  const o0 = await eventCreateOccurrenceId(OFFICER, ownKey, 0);
  const o1 = await eventCreateOccurrenceId(OFFICER, ownKey, 1);

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const result = await commit();

    if (id === o0) t.mock.timers.setTime(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS);

    return result;
  };

  const ownOutcome = await h.createRepeat(ownKey);

  h.hooks.onCreate = undefined;
  assert.equal(ownOutcome.kind, "partial_commit");
  assert.equal(ownOutcome.decision.refusalStatus, 409);
  assert.equal(ownOutcome.decision.refusalReason, "conflict");
  assert.equal(h.persistedObjects.has(o1), false);
  assert.equal(h.readRow(o0)?.status, "retry_required");
  assert.ok(h.readRow(o0)?.input_json !== null, "own lease expiry must not wipe input_json as a key conflict");
  assert.equal(h.readRow(o0)?.lease_owner, null);

  t.mock.timers.setTime(NOW_MS);
  const soonStartMs = NOW_MS + EVENT_REPEAT_LEASE_RENEW_STEP_MS + 5_000;
  const soonInput = repeatInput({ startsAt: new Date(soonStartMs).toISOString(), endsAt: new Date(soonStartMs + 3_600_000).toISOString() });
  const soonKey = "mid-start-expiry-001";
  const s0 = await eventCreateOccurrenceId(OFFICER, soonKey, 0);
  const s1 = await eventCreateOccurrenceId(OFFICER, soonKey, 1);

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const result = await commit();

    if (id === s0) t.mock.timers.setTime(soonStartMs);

    return result;
  };

  const soonOutcome = await h.createRepeat(soonKey, soonInput);

  h.hooks.onCreate = undefined;
  assert.equal(soonOutcome.kind, "partial_commit");
  assert.equal(soonOutcome.decision.refusalStatus, 400);
  assert.equal(h.persistedObjects.has(s1), false);
  assert.equal(h.readRow(s0)?.status, "retry_required");
  assert.equal(h.readRow(s0)?.lease_owner, null);
});

test("runEventRepeatMaintenance isolates prune, due query, and malformed rows while preserving LeaseLost", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });
  t.mock.method(console, "warn", () => {});

  const key = "maint-isolate-key-01";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);

  await h.interruptRepeat(id1, key);

  const oldKey = "maint-prune-key-0001";
  const p0 = await eventCreateOccurrenceId(OFFICER, oldKey, 0);
  const p1 = await eventCreateOccurrenceId(OFFICER, oldKey, 1);

  await h.interruptRepeat(p1, oldKey);
  await run(h.env.DB, dismissEventRepeatCreate(p0, NOW));
  h.database.prepare("UPDATE event_repeat_creates SET updated_at = ? WHERE id = ?").run(new Date(NOW_MS - EVENT_REPEAT_RETENTION_MS - 1_000).toISOString(), p0);

  h.hooks.onDbRun = (query, run) => {
    if (query.trimStart().startsWith("DELETE FROM event_repeat_creates")) throw new Error("prune boom");

    return run();
  };

  const afterPruneFail = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  h.hooks.onDbRun = undefined;
  assert.equal(afterPruneFail.prunedRows, 0);
  assert.equal(afterPruneFail.scannedBatches, 1);
  assert.equal(afterPruneFail.peekedOccurrences, 3);
  assert.ok(h.readRow(p0) !== null);

  h.database.prepare("UPDATE event_repeat_creates SET reconcile_due_at = ? WHERE id = ?").run(NOW_MS, id0);
  h.hooks.onDbAll = (query, all) => {
    if (query.includes("FROM event_repeat_creates")) throw new Error("due boom");

    return all();
  };

  const afterDueFail = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  h.hooks.onDbAll = undefined;
  assert.equal(afterDueFail.prunedRows, 1);
  assert.equal(afterDueFail.scannedBatches, 0);
  assert.equal(h.readRow(p0), null);

  h.hooks.onDbAll = async (query, all) => {
    const res = await all();

    return query.includes("FROM event_repeat_creates") ? { results: [{ bad: true }, ...res.results] } : res;
  };

  const withMalformed = await run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW));

  h.hooks.onDbAll = undefined;
  assert.equal(withMalformed.scannedBatches, 2);
  assert.equal(withMalformed.peekedOccurrences, 3);

  h.hooks.onDbRun = (query, run) => {
    if (query.trimStart().startsWith("DELETE FROM event_repeat_creates")) throw new LeaseLost("prune lease lost");

    return run();
  };

  await assert.rejects(run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW)), LeaseLost);
  h.hooks.onDbRun = undefined;

  h.hooks.onDbAll = (query, all) => {
    if (query.includes("FROM event_repeat_creates")) throw new LeaseLost("due lease lost");

    return all();
  };

  await assert.rejects(run(h.env.DB, runEventRepeatMaintenance(h.objects, NOW)), LeaseLost);
  h.hooks.onDbAll = undefined;
});

test("delayed stub.create RPC after confirmRepeat cannot write after expiry + DELETE, takeover, early lease release, or own expiry", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  for (const mode of ["initial", "resume", "keyed"] as const) {
    t.mock.timers.setTime(NOW_MS);
    const key = `rpc-dismiss-${mode}-0001`;
    const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
    const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
    const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);
    const targetId = mode === "initial" ? id0 : id1;

    if (mode !== "initial") {
      await h.interruptRepeat(id1, key);
    }

    const paused = deferred();
    const resume = deferred();

    h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
      if (id === targetId) {
        paused.resolve();
        await resume.promise;
      }

      return commit();
    };

    const writerPromise = mode === "resume"
      ? h.retryRepeat(id0, "website", NOW)
      : h.createRepeat(key);

    await paused.promise;
    const expiredMs = NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS;
    const expiredIso = new Date(expiredMs).toISOString();

    t.mock.timers.setTime(expiredMs);
    const delRes = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), expiredIso, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

    assert.equal(delRes.status, 200, `${mode}: DELETE succeeds after lease expiry`);
    const beforeResume = h.snapshotWrites();

    resume.resolve();
    const outcome = await writerPromise;

    h.hooks.onCreate = undefined;

    if (mode === "initial") {
      assert.equal(outcome.kind, "refused", `${mode}: delayed RPC is refused at owner`);
      assert.equal("status" in outcome ? outcome.status : outcome.decision.status, 409);
      assert.equal("reason" in outcome ? outcome.reason : outcome.decision.reason, "conflict");
    } else {
      assert.equal(outcome.kind, "partial_commit", `${mode}: delayed RPC stops closed at target occurrence`);
      assert.equal(outcome.decision.failedIndex, 1);
      assert.equal(outcome.decision.failureKind, "refused");
      assert.equal(outcome.decision.refusalStatus, 409);
      assert.equal(outcome.decision.refusalReason, "conflict");
    }

    assert.equal(h.counts.sqlWrites, beforeResume.sqlWrites, `${mode}: zero DO SQLite writes on refused delayed RPC`);
    assert.equal(h.counts.alarmWrites, beforeResume.alarmWrites, `${mode}: zero DO alarm writes on refused delayed RPC`);
    assert.equal(h.counts.discordPosts, beforeResume.discordPosts, `${mode}: zero Discord posts on refused delayed RPC`);
    assert.equal(h.tableCount(targetId), 0, `${mode}: target owner stays uninitialized`);
    assert.equal(h.indexCount(targetId), 0, `${mode}: no event_index row written for target`);
    assert.equal(h.tableCount(id2), 0, `${mode}: remaining occurrence untouched`);
    assert.equal(h.readRow(id0)?.status, "dismissed", `${mode}: dismissed status preserved`);
    assert.equal(h.readRow(id0)?.lease_owner, null, `${mode}: lease_owner stays cleared`);
  }

  t.mock.timers.setTime(NOW_MS);
  const takeoverKey = "rpc-takeover-key-001";
  const t0 = await eventCreateOccurrenceId(OFFICER, takeoverKey, 0);
  const t1 = await eventCreateOccurrenceId(OFFICER, takeoverKey, 1);
  const t2 = await eventCreateOccurrenceId(OFFICER, takeoverKey, 2);

  await h.interruptRepeat(t1, takeoverKey);

  const stalePaused = deferred();
  const staleResume = deferred();
  const winnerPaused = deferred();
  const winnerResume = deferred();
  let t1Calls = 0;

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    if (id === t1) {
      t1Calls += 1;

      if (t1Calls === 1) {
        stalePaused.resolve();
        await staleResume.promise;
      } else if (t1Calls === 2) {
        winnerPaused.resolve();
        await winnerResume.promise;
      }
    }

    return commit();
  };

  const stalePromise = h.retryRepeat(t0, "website", NOW);

  await stalePaused.promise;
  const takeoverMs = NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS;
  const takeoverIso = new Date(takeoverMs).toISOString();

  t.mock.timers.setTime(takeoverMs);
  const winnerPromise = h.retryRepeat(t0, "activity", takeoverIso);

  await winnerPaused.promise;
  const winnerLease = h.readRow(t0)?.lease_owner;

  assert.ok(winnerLease !== null, "winner holds active lease");
  const beforeStale = h.snapshotWrites();

  staleResume.resolve();
  const staleOutcome = await stalePromise;

  assert.equal(staleOutcome.kind, "partial_commit");
  assert.equal(staleOutcome.decision.refusalStatus, 409);
  assert.equal(staleOutcome.decision.refusalReason, "conflict");
  assert.equal(h.counts.sqlWrites, beforeStale.sqlWrites, "stale RPC executes zero DO SQLite writes after takeover");
  assert.equal(h.counts.alarmWrites, beforeStale.alarmWrites, "stale RPC executes zero DO alarm writes after takeover");
  assert.equal(h.tableCount(t1), 0, "stale RPC leaves target owner uninitialized");
  assert.equal(h.indexCount(t1), 0, "stale RPC writes no event_index row");
  assert.equal(h.readRow(t0)?.lease_owner, winnerLease, "stale RPC preserves winner lease");

  winnerResume.resolve();
  const winnerOutcome = await winnerPromise;

  h.hooks.onCreate = undefined;
  assert.equal(winnerOutcome.kind, "applied");
  assert.equal(h.readRow(t0)?.status, "completed");
  assert.equal(h.indexCount(t1), 1);
  assert.equal(h.indexCount(t2), 1);

  for (const dismissAfterRelease of [false, true] as const) {
    t.mock.timers.setTime(NOW_MS);
    const ackKey = `rpc-lost-ack-${dismissAfterRelease ? "del" : "rel"}`;
    const a0 = await eventCreateOccurrenceId(OFFICER, ackKey, 0);
    const a1 = await eventCreateOccurrenceId(OFFICER, ackKey, 1);
    let delayedCommit: (() => Promise<EventChange>) | undefined;

    h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
      if (id === a1) {
        delayedCommit = commit;
        throw new Error("synthetic lost RPC acknowledgement");
      }

      return commit();
    };

    const lostOutcome = await h.createRepeat(ackKey);

    h.hooks.onCreate = undefined;
    assert.equal(lostOutcome.kind, "partial_commit");
    assert.equal(lostOutcome.decision.failureKind, "unknown_commit");
    assert.equal(h.readRow(a0)?.lease_owner, null, "finishRepeat released lease early before 45s");

    if (dismissAfterRelease) {
      const del = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${a0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

      assert.equal(del.status, 200);
    }

    const beforeLate = h.snapshotWrites();
    const lateResult = await (delayedCommit ?? assert.fail("expected captured delayed commit"))();

    assert.ok("error" in lateResult && lateResult.status === 409, "early-released delayed RPC is refused at owner");
    assert.equal(h.counts.sqlWrites, beforeLate.sqlWrites);
    assert.equal(h.counts.alarmWrites, beforeLate.alarmWrites);
    assert.equal(h.tableCount(a1), 0);
    assert.equal(h.indexCount(a1), 0);
    assert.equal(h.readRow(a0)?.status, dismissAfterRelease ? "dismissed" : "retry_required");
  }

  t.mock.timers.setTime(NOW_MS);
  const ownKey = "rpc-own-expiry-00001";
  const o0 = await eventCreateOccurrenceId(OFFICER, ownKey, 0);
  const o1 = await eventCreateOccurrenceId(OFFICER, ownKey, 1);
  const ownPaused = deferred();
  const ownResume = deferred();

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    if (id === o1) {
      ownPaused.resolve();
      await ownResume.promise;
    }

    return commit();
  };

  const ownPromise = h.createRepeat(ownKey);

  await ownPaused.promise;
  t.mock.timers.setTime(NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS);
  const beforeOwn = h.snapshotWrites();

  ownResume.resolve();
  const ownOutcome = await ownPromise;

  h.hooks.onCreate = undefined;
  assert.equal(ownOutcome.kind, "partial_commit");
  assert.equal(ownOutcome.decision.refusalStatus, 409);
  assert.equal(ownOutcome.decision.refusalReason, "conflict");
  assert.equal(h.counts.sqlWrites, beforeOwn.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeOwn.alarmWrites);
  assert.equal(h.tableCount(o1), 0);
  assert.equal(h.indexCount(o1), 0);
  assert.equal(h.readRow(o0)?.status, "retry_required");
  assert.ok(h.readRow(o0)?.input_json !== null);
  assert.equal(h.readRow(o0)?.lease_owner, null);
});

test("elapsed time under 15s cannot write after first_starts_at between occurrences or in delayed RPC", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const soonStartMs = NOW_MS + 5_000;
  const soonInput = repeatInput({ startsAt: new Date(soonStartMs).toISOString(), endsAt: new Date(soonStartMs + 3_600_000).toISOString() });
  const key1 = "sub-15s-start-key-01";
  const s0 = await eventCreateOccurrenceId(OFFICER, key1, 0);
  const s1 = await eventCreateOccurrenceId(OFFICER, key1, 1);

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    const res = await commit();

    if (id === s0) t.mock.timers.setTime(soonStartMs);

    return res;
  };

  const out1 = await h.createRepeat(key1, soonInput);

  h.hooks.onCreate = undefined;
  assert.equal(out1.kind, "partial_commit");
  assert.equal(out1.decision.failedIndex, 1);
  assert.equal(out1.decision.refusalStatus, 400);
  assert.equal(h.tableCount(s1), 0);
  assert.equal(h.readRow(s0)?.lease_owner, null);

  t.mock.timers.setTime(NOW_MS);
  const key2 = "sub-15s-rpc-key-0001";
  const d0 = await eventCreateOccurrenceId(OFFICER, key2, 0);
  const d1 = await eventCreateOccurrenceId(OFFICER, key2, 1);
  const paused = deferred();
  const resume = deferred();

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    if (id === d1) {
      paused.resolve();
      await resume.promise;
    }

    const res = await commit();

    if (id === d0) t.mock.timers.setTime(NOW_MS + 4_000);

    return res;
  };

  const out2Promise = h.createRepeat(key2, soonInput);

  await paused.promise;
  t.mock.timers.setTime(soonStartMs);
  const before = h.snapshotWrites();

  resume.resolve();
  const out2 = await out2Promise;

  h.hooks.onCreate = undefined;
  assert.equal(out2.kind, "partial_commit");
  assert.equal(out2.decision.failedIndex, 1);
  assert.equal(out2.decision.refusalStatus, 400);
  assert.equal(h.counts.sqlWrites, before.sqlWrites);
  assert.equal(h.counts.alarmWrites, before.alarmWrites);
  assert.equal(h.tableCount(d1), 0);
});

test("a lost RPC reply cannot release an owner write while its D1 confirmation is in flight", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });
  const key = "lost-ack-during-confirm";
  const id = await eventCreateOccurrenceId(OFFICER, key, 0);
  const confirmed = deferred();
  const resume = deferred();
  let pending: Promise<EventChange> | undefined;

  h.hooks.onDbRun = async (query, run) => {
    const result = await run();

    if (query.includes("RETURNING lease_until, first_starts_at")) {
      confirmed.resolve();
      await resume.promise;
    }

    return result;
  };

  h.hooks.onCreate = async (_id, _input, _creator, _now, _series, commit) => {
    pending = commit();
    await confirmed.promise;
    throw new Error("lost RPC reply");
  };

  const outcome = await h.createRepeat(key);
  const dismiss = (now: string) => run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), now, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(outcome.kind, "unknown_commit");
  assert.equal((await dismiss(NOW)).status, 409);
  const expired = NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS;

  t.mock.timers.setTime(expired);
  assert.equal((await dismiss(new Date(expired).toISOString())).status, 200);
  const before = h.snapshotWrites();

  resume.resolve();
  const late = await pending;

  assert.ok(late && "error" in late && late.status === 409);
  assert.equal(h.counts.sqlWrites, before.sqlWrites);
  assert.equal(h.counts.alarmWrites, before.alarmWrites);
  assert.equal(h.counts.discordPosts, before.discordPosts);
});

test("in-flight D1 response delay inside EventObject.create stops closed after expiry + DELETE, takeover, or first_starts_at", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "db-delay-dismiss-001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
  const { paused, resume } = h.pauseSecondConfirmation();

  const writerPromise = h.createRepeat(key);

  await paused.promise;
  const expiredMs = NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS;

  t.mock.timers.setTime(expiredMs);
  const delRes = await run(h.env, handleEventApi(new Request(`https://tiger.test/events/api/events/repeats/${id0}`, { method: "DELETE" }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), new Date(expiredMs).toISOString(), { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(delRes.status, 200);
  const before = h.snapshotWrites();

  h.hooks.onDbRun = undefined;
  resume.resolve();
  const outcome = await writerPromise;

  assert.equal(outcome.kind, "partial_commit");
  assert.equal(outcome.decision.failedIndex, 1);
  assert.equal(outcome.decision.refusalStatus, 409);
  assert.equal(outcome.decision.refusalReason, "conflict");
  assert.equal(h.counts.sqlWrites, before.sqlWrites);
  assert.equal(h.counts.alarmWrites, before.alarmWrites);
  assert.equal(h.tableCount(id1), 0);
  assert.equal(h.indexCount(id1), 0);
  assert.equal(h.readRow(id0)?.status, "dismissed");

  t.mock.timers.setTime(NOW_MS);
  const takeKey = "db-delay-takeover-01";
  const k0 = await eventCreateOccurrenceId(OFFICER, takeKey, 0);
  const k1 = await eventCreateOccurrenceId(OFFICER, takeKey, 1);
  const winnerPaused = deferred();
  const winnerResume = deferred();
  const { paused: takePaused, resume: takeResume } = h.pauseSecondConfirmation();

  const stalePromise = h.createRepeat(takeKey);

  await takePaused.promise;
  h.hooks.onDbRun = undefined;
  const takeoverMs = NOW_MS + EVENT_REPEAT_WRITE_LEASE_MS;

  t.mock.timers.setTime(takeoverMs);
  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit) => {
    if (id === k1) {
      winnerPaused.resolve();
      await winnerResume.promise;
    }

    return commit();
  };

  const winnerPromise = run(h.env, retryEventRepeatCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), batchId: k0, source: "activity", now: new Date(takeoverMs).toISOString() }));

  await winnerPaused.promise;
  const winnerLease = h.readRow(k0)?.lease_owner;

  assert.ok(winnerLease !== null);
  const beforeTake = h.snapshotWrites();

  takeResume.resolve();
  const staleOutcome = await stalePromise;

  assert.equal(staleOutcome.kind, "partial_commit");
  assert.equal(staleOutcome.decision.failedIndex, 1);
  assert.equal(staleOutcome.decision.refusalStatus, 409);
  assert.equal(staleOutcome.decision.refusalReason, "conflict");
  assert.equal(h.counts.sqlWrites, beforeTake.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeTake.alarmWrites);
  assert.equal(h.tableCount(k1), 0);
  assert.equal(h.indexCount(k1), 0);
  assert.equal(h.readRow(k0)?.lease_owner, winnerLease);

  h.hooks.onCreate = undefined;
  winnerResume.resolve();
  assert.equal((await winnerPromise).kind, "applied");
  assert.equal(h.readRow(k0)?.status, "completed");

  t.mock.timers.setTime(NOW_MS);
  const soonStartMs = NOW_MS + 5_000;
  const soonInput = repeatInput({ startsAt: new Date(soonStartMs).toISOString(), endsAt: new Date(soonStartMs + 3_600_000).toISOString() });
  const startKey = "db-delay-start-00001";
  const s1 = await eventCreateOccurrenceId(OFFICER, startKey, 1);
  const { paused: startPaused, resume: startResume } = h.pauseSecondConfirmation();

  const startPromise = h.createRepeat(startKey, soonInput);

  await startPaused.promise;
  t.mock.timers.setTime(soonStartMs);
  const beforeStart = h.snapshotWrites();

  h.hooks.onDbRun = undefined;
  startResume.resolve();
  const startOutcome = await startPromise;

  assert.equal(startOutcome.kind, "partial_commit");
  assert.equal(startOutcome.decision.failedIndex, 1);
  assert.equal(startOutcome.decision.refusalStatus, 400);
  assert.equal(h.counts.sqlWrites, beforeStart.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeStart.alarmWrites);
  assert.equal(h.tableCount(s1), 0);
  assert.equal(h.indexCount(s1), 0);
});

test("EventObject.create rejects scoped writer mismatches and owner D1 outages with zero owner effects, keeping single and weekly callers unfenced", async t => {
  const h = await openHarness();

  t.after(() => h.close());
  t.mock.timers.enable({ apis: ["Date"], now: NOW_MS });

  const key = "scope-fence-key-0001";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
  const foreignId = "deadbeefcafebabe";
  const paused = deferred();
  const resume = deferred();
  let observedRepeat: EventRepeatWriter | undefined;

  h.hooks.onCreate = async (id, _i, _c, _n, _s, commit, repeat) => {
    if (id === id1) {
      observedRepeat = repeat;
      paused.resolve();
      await resume.promise;
    }

    return commit();
  };

  const runPromise = h.createRepeat(key);

  await paused.promise;
  const writer = observedRepeat ?? assert.fail("expected repeat writer identity on finite repeat");

  assert.equal(writer.batchId, id0);
  assert.equal(writer.resumed, false);

  const occurrence = repeatInput({ repeat: null });
  const beforeScope = h.snapshotWrites();

  const wrongEvent = await h.getInstance(foreignId).create(foreignId, occurrence, OFFICER, NOW, undefined, false, writer);
  const wrongCreator = await h.getInstance(id1).create(id1, occurrence, OTHER_OFFICER, NOW, undefined, false, writer);
  const wrongChannel = await h.getInstance(id1).create(id1, repeatInput({ channelId: PRIVATE_CHANNEL, repeat: null }), OFFICER, NOW, undefined, false, writer);

  assert.ok("error" in wrongEvent && wrongEvent.status === 409);
  assert.ok("error" in wrongCreator && wrongCreator.status === 409);
  assert.ok("error" in wrongChannel && wrongChannel.status === 409);
  assert.equal(h.counts.sqlWrites, beforeScope.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeScope.alarmWrites);
  assert.equal(h.tableCount(foreignId), 0);
  assert.equal(h.tableCount(id1), 0);

  const beforeBad = { ...h.snapshotWrites(), d1Reads: h.counts.d1Reads };

  const withSeries = await h.getInstance(id1).create(id1, occurrence, OFFICER, NOW, "1111222233334444", false, writer);
  const badBatch = await h.getInstance(id1).create(id1, occurrence, OFFICER, NOW, undefined, false, { ...writer, batchId: "not-hex" });
  const emptyLease = await h.getInstance(id1).create(id1, occurrence, OFFICER, NOW, undefined, false, { ...writer, leaseOwner: "" });
  const paddedLease = await h.getInstance(id1).create(id1, occurrence, OFFICER, NOW, undefined, false, { ...writer, leaseOwner: ` ${writer.leaseOwner} ` });

  assert.ok("error" in withSeries && withSeries.status === 400);
  assert.ok("error" in badBatch && badBatch.status === 400);
  assert.ok("error" in emptyLease && emptyLease.status === 400);
  assert.ok("error" in paddedLease && paddedLease.status === 400);
  assert.equal(h.counts.d1Writes, beforeBad.d1Writes, "malformed writer identities skip D1");
  assert.equal(h.counts.d1Reads, beforeBad.d1Reads, "malformed writer identities skip D1 reads");
  assert.equal(h.counts.sqlWrites, beforeBad.sqlWrites);
  assert.equal(h.tableCount(id1), 0);

  const beforeOutage = h.snapshotWrites();

  h.hooks.onDbRun = (query, run) => {
    if (query.includes("RETURNING lease_until, first_starts_at")) throw new Error("owner D1 outage");

    return run();
  };

  await assert.rejects(
    () => h.getInstance(id1).create(id1, occurrence, OFFICER, NOW, undefined, false, writer),
    error => Predicate.isTagged(error, "D1Failed")
      && error instanceof Error
      && "operation" in error
      && error.operation === "event-repeat.confirmLease"
      && error.cause instanceof Error
      && /owner D1 outage/u.test(error.cause.message),
  );
  h.hooks.onDbRun = undefined;
  assert.equal(h.counts.sqlWrites, beforeOutage.sqlWrites);
  assert.equal(h.counts.alarmWrites, beforeOutage.alarmWrites);
  assert.equal(h.tableCount(id1), 0);

  h.hooks.onCreate = undefined;
  resume.resolve();
  assert.equal((await runPromise).kind, "applied");
  assert.equal(h.readRow(id0)?.status, "completed");

  const seenRepeats: (EventRepeatWriter | undefined)[] = [];

  h.hooks.onCreate = (_id, _i, _c, _n, _s, commit, repeat) => {
    seenRepeats.push(repeat);

    return commit();
  };

  const beforeSingle = h.counts.d1Writes;

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: repeatInput({ repeat: null }), key: "unfenced-single-0001", source: "website", now: NOW, requireOfficer: true }))).kind, "applied");
  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: raidInput(), key: "unfenced-weekly-0001", source: "website", now: NOW, requireOfficer: false, weekly: { until: "2026-12-01" } }))).kind, "applied");
  h.hooks.onCreate = undefined;
  assert.ok(seenRepeats.length >= 2);
  assert.equal(seenRepeats.every(item => item === undefined), true, "single and weekly callers never pass repeat writer identity");
  assert.ok(h.counts.d1Writes > beforeSingle);
});
