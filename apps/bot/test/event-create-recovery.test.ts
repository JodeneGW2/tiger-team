import { deferred } from "./away-fixture.ts";
import { OFFICER, OFFICER_ROLE, FUTURE_START, FUTURE_END, EVENTS_CHANNEL, makeActor, officerWebsiteRequest, generalInput, eventSessions } from "./event-create-fixture.ts";
import { eventObjectModule, type StubStorage } from "./event-object-fixture.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { openFixture } from "./core/addon-fixture.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { runEventSeriesMaintenance } from "../src/events-series.ts";
import { eventTools } from "../src/agent-events.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { RequestTime } from "../src/capabilities/contract.ts";
import {
  EventCreateAccess,
  EventCreateRequest,
  eventCreate,
  eventCreateOccurrenceId,
  eventCreateSeriesId,
  eventCreateSeriesOccurrenceId,
  type EventCreateSnapshot,
} from "../src/capabilities/event-create.ts";
import type { CommandContext, CommandEnv } from "../src/command-context.ts";
import { openDungeonForm } from "../src/dungeon-form.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import { runEventCreate } from "../src/events-create-action.ts";
import { decodeEventInput, decodeEventSnapshot, roleOptions, type EventChange, type EventInput } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { EventStore, type EventSql } from "../src/events-store.ts";
import {
  createGuildRun,
  prepareDungeonComponent,
  handleEventApi,
  handleEventCommand,
  handleEventRequest,
  type EventAppEnv,
} from "../src/events.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run, type WithDb, type WithDbContext, runPrepared, invokeCapability as invoke, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const AFTER_START = "2026-11-10T02:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const MEMBER = "400000000000000011";

const OTHER_MEMBER = "400000000000000012";

const OUTSIDER = "400000000000000077";

const OWNER = "400000000000000099";

const LFG_CHANNEL = "300000000000000001";

const RAID_CHANNEL = "300000000000000002";

const OPTIONAL_CHANNEL = "300000000000000003";

const BOT_ROLE = "600000000000000002";

const MEMBER_ROLE = "600000000000000003";

const ASSIGNABLE_ROLE = "600000000000000004";

const SECRET = "synthetic-event-recovery-secret-32-chars";

const FULL_PERMISSIONS = String([10n, 11n, 14n, 16n, 28n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const NO_THREAD_PERMISSIONS = String([10n, 11n, 14n, 16n].reduce((mask, bit) => mask | (1n << bit), 0n));

const VIEW_ONLY_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const eventBodySchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  organizerName: Schema.optional(Schema.NullOr(Schema.String)),
  seriesId: Schema.optional(Schema.String),
  version: positiveInt,
});

const calendarReplySchema = Schema.Struct({
  outcome: Schema.Literals(["applied", "refused"]),
  reason: Schema.String,
  message: Schema.String,
  event_id: Schema.String,
  result: Schema.String,
});

const chatReplySchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
  run: Schema.optional(Schema.Struct({ eventId: Schema.String, title: Schema.String })),
});

const interactionReplySchema = Schema.Struct({
  data: Schema.Struct({ content: Schema.optional(Schema.String), custom_id: Schema.optional(Schema.String) }),
});

const snapshotRowSchema = Schema.Struct({ snapshot: Schema.String });

type EventObjectInstance = Required<Pick<EventObjectStub, "create" | "peekCreate" | "read" | "signup" | "edit" | "transition" | "remove" | "wake">> & {
  alarm(): Promise<void>;
};

type EventObjectClass = new (ctx: { readonly storage: StubStorage }, env: {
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

function snowflakeAt(iso: string): string {
  return String((BigInt(Date.parse(iso)) - 1420070400000n) << 22n | 1n);
}

function raidInput(overrides: Partial<EventInput> = {}): EventInput {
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
    ...overrides,
  });
}

interface HarnessHooks {
  onGetByName?: ((name: string) => void) | undefined;
  onCreate?: ((id: string, input: EventInput, creatorId: string, now: string, seriesId: string | undefined, commit: () => Promise<EventChange>) => Promise<EventChange>) | undefined;
  onPeek?: ((id: string, peek: () => Promise<EventChange | null>) => Promise<EventChange | null>) | undefined;
  onDbFirst?: ((query: string) => void) | undefined;
}

interface HarnessCounts {
  channelFetches: number;
  d1Reads: number;
  d1Writes: number;
  sqlWrites: number;
  alarmWrites: number;
  getAlarms: number;
  readonly createCalls: string[];
  readonly peekCalls: string[];
  readonly readCalls: string[];
}

interface HarnessState {
  membershipStatus: number;
  channelsFail: boolean;
  rolesFail: boolean;
  botCanManageThreads: boolean;
  hideEventsChannel: boolean;
  hideRaidChannel: boolean;
  omitPeekCreate: boolean;
}

async function openHarness() {
  const EventObjectCtor = await loadEventObject();
  const fixture = await openFixture();
  const { database, d1 } = fixture;

  setEventLeaseClock(database, () => Date.now());

  for (const [id, name, rank] of [
    [OFFICER, "Officer One", "officer"],
    [MEMBER, "Member One", "raider"],
    [OTHER_MEMBER, "Member Two", "raider"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, name, rank, "2026-01-01T00:00:00.000Z");
  }

  const hooks: HarnessHooks = {};

  const counts: HarnessCounts = {
    channelFetches: 0,
    d1Reads: 0,
    d1Writes: 0,
    sqlWrites: 0,
    alarmWrites: 0,
    getAlarms: 0,
    createCalls: [],
    peekCalls: [],
    readCalls: [],
  };

  const state: HarnessState = {
    membershipStatus: 200,
    channelsFail: false,
    rolesFail: false,
    botCanManageThreads: true,
    hideEventsChannel: false,
    hideRaidChannel: false,
    omitPeekCreate: false,
  };

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values) => wrapStatement(query, stmt.bind(...values)),
    first: () => {
      counts.d1Reads += 1;
      hooks.onDbFirst?.(query);

      return stmt.first();
    },
    all: () => {
      counts.d1Reads += 1;

      return stmt.all();
    },
    run: () => {
      counts.d1Writes += 1;

      return stmt.run();
    },
  });

  const trackedDb: D1Database = {
    prepare: query => wrapStatement(query, d1.prepare(query)),
  };

  if (d1.batch !== undefined) {
    const baseBatch = d1.batch.bind(d1);

    Object.assign(trackedDb, {
      batch: (statements: readonly D1PreparedStatement[]) => {
        counts.d1Writes += 1;

        return baseBatch(statements);
      },
    });
  }

  const instances = new Map<string, { readonly db: DatabaseSync; readonly object: EventObjectInstance }>();

  const ensureInstance = (name: string) => {
    const existing = instances.get(name);

    if (existing !== undefined) return existing;
    const objDb = new DatabaseSync(":memory:");
    const baseSql = sqliteEventSql(objDb);
    const baseTx = baseSql.transactionSync ?? assert.fail("sqliteEventSql requires transactionSync");
    let alarm: number | null = null;
    let ready = false;

    const trackedSql: EventSql = {
      exec: (query, ...bindings) => {
        if (ready && !query.trimStart().startsWith("SELECT")) counts.sqlWrites += 1;

        return baseSql.exec(query, ...bindings);
      },
      transactionSync: closure => {
        if (ready) counts.sqlWrites += 1;

        return baseTx(closure);
      },
    };

    const storage: StubStorage = {
      sql: trackedSql,
      transactionSync: trackedSql.transactionSync ?? baseTx,
      setAlarm: async at => {
        counts.alarmWrites += 1;
        alarm = at;
      },
      getAlarm: async () => {
        counts.getAlarms += 1;

        return alarm;
      },
      deleteAlarm: async () => {
        counts.alarmWrites += 1;
        alarm = null;
      },
    };

    const object = new EventObjectCtor({ storage }, { DB: trackedDb });

    ready = true;
    const entry = { db: objDb, object };

    instances.set(name, entry);

    return entry;
  };

  const objects: EventNamespace = {
    getByName(name): EventObjectStub {
      hooks.onGetByName?.(name);

      const base: EventObjectStub = {
        create: (id, input, creatorId, now, seriesId, quiet, repeat) => {
          counts.createCalls.push(id);
          const commit = () => ensureInstance(name).object.create(id, input, creatorId, now, seriesId, quiet, repeat);

          return hooks.onCreate === undefined ? commit() : hooks.onCreate(id, input, creatorId, now, seriesId, commit);
        },
        read: forRemoval => {
          counts.readCalls.push(name);

          return ensureInstance(name).object.read(forRemoval);
        },
        signup: (...args) => ensureInstance(name).object.signup(...args),
        edit: (...args) => ensureInstance(name).object.edit(...args),
        transition: (...args) => ensureInstance(name).object.transition(...args),
        remove: expectedVersion => ensureInstance(name).object.remove(expectedVersion),
        wake: () => ensureInstance(name).object.wake(),
      };

      if (state.omitPeekCreate) return base;

      return {
        ...base,
        peekCreate: (id, input, creatorId, seriesId) => {
          counts.peekCalls.push(id);
          const peek = () => ensureInstance(name).object.peekCreate(id, input, creatorId, seriesId);

          return hooks.onPeek === undefined ? peek() : hooks.onPeek(id, peek);
        },
      };
    },
  };

  const transport: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: OWNER });

    if (path.endsWith(`/members/${OFFICER}`)) {
      return state.membershipStatus === 200
        ? Response.json({ user: { id: OFFICER, username: "Officer One" }, roles: [OFFICER_ROLE] })
        : new Response("unavailable", { status: state.membershipStatus });
    }

    if (path.endsWith(`/members/${MEMBER}`)) {
      return state.membershipStatus === 200
        ? Response.json({ user: { id: MEMBER, username: "Member One" }, roles: [MEMBER_ROLE] })
        : new Response("unavailable", { status: state.membershipStatus });
    }

    if (path.endsWith(`/members/${OUTSIDER}`)) return new Response(null, { status: 404 });

    if (path.endsWith("/users/@me")) return Response.json({ id: BOT });

    if (path.endsWith(`/members/${BOT}`)) return Response.json({ user: { id: BOT, username: "Bot" }, roles: [BOT_ROLE] });

    if (path.endsWith("/roles")) {
      if (state.rolesFail) throw new Error("roles unavailable");

      return Response.json([
        { id: GUILD, name: "@everyone", permissions: VIEW_ONLY_PERMISSIONS, position: 0, managed: false },
        { id: ASSIGNABLE_ROLE, name: "Raider Ping", permissions: "0", position: 1, managed: false },
        { id: MEMBER_ROLE, name: "Member", permissions: VIEW_ONLY_PERMISSIONS, position: 2, managed: false },
        { id: OFFICER_ROLE, name: "Officer", permissions: FULL_PERMISSIONS, position: 5, managed: false },
        { id: BOT_ROLE, name: "Bot", permissions: state.botCanManageThreads ? FULL_PERMISSIONS : NO_THREAD_PERMISSIONS, position: 10, managed: false },
      ]);
    }

    if (path.endsWith("/channels")) {
      counts.channelFetches += 1;

      if (state.channelsFail) throw new Error("channels unavailable");

      const channels = [
        { id: LFG_CHANNEL, guild_id: GUILD, name: "lfg", type: 0, permission_overwrites: [] },
        { id: OPTIONAL_CHANNEL, guild_id: GUILD, name: "optional-raids", type: 0, permission_overwrites: [] },
      ];

      if (!state.hideRaidChannel) {
        channels.push({ id: RAID_CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] });
      }

      if (!state.hideEventsChannel) {
        channels.push({ id: EVENTS_CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] });
      }

      return Response.json(channels);
    }

    throw new Error(`Unexpected Discord path: ${path}`);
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
    DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: OPTIONAL_CHANNEL,
    DISCORD_ACTIVITY_MODE: "ready",
    EVENT_OBJECT: objects,
    ASSETS: { async fetch() { throw new Error("unused"); } },
  };

  const commandEnv: WithDb<CommandEnv> = {
    ...env,
    AH_FILES: new MemoryAuctionBucket(),
    DISCORD_TRIAL_ROLE_ID: MEMBER_ROLE,
    DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL,
    DISCORD_REVIEW_CHANNEL_ID: EVENTS_CHANNEL,
    DISCORD_OFFICERS_CHANNEL_ID: EVENTS_CHANNEL,
    DISCORD_PREP_CHANNEL_ID: EVENTS_CHANNEL,
    FILES: { async get() { return null; } },
    JOBS: { async send() { return undefined; } },
    AI: { async run() { return { response: "" }; } },
    AI_GATEWAY_NAME: "synthetic",
    AI_REVIEW_MODEL: "synthetic",
  };

  const makeCommandContext = (now: string): WithDbContext<CommandContext> => ({
    env: commandEnv,
    context: { waitUntil() { return undefined; } },
    transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    now,
  });

  const installKey = async (memberId: string) => (await fixture.memberInstall(memberId)).update_key;

  const snapshotWrites = () => ({
    d1Writes: counts.d1Writes,
    sqlWrites: counts.sqlWrites,
    alarmWrites: counts.alarmWrites,
    getAlarms: counts.getAlarms,
  });

  const close = () => {
    for (const entry of instances.values()) entry.db.close();
    database.close();
  };

  return {
    database,
    env,
    transport,
    instances,
    hooks,
    counts,
    state,
    ensureInstance,
    makeCommandContext,
    installKey,
    ...eventSessions(database, SECRET),
    snapshotWrites,
    close,
  };
}

test("single, repeat, and weekly requests recover after start passes with canonical original input and zero writes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();

  t.after(() => h.close());

  const channels = [
    { id: EVENTS_CHANNEL, name: "events", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
    { id: OPTIONAL_CHANNEL, name: "optional-raids", canManageThreads: true },
  ];

  const singleKey = "recover-single-key-01";
  const singleId = await eventCreateOccurrenceId(OFFICER, singleKey, 0);
  const single = generalInput();
  let dropOnce = true;

  h.hooks.onCreate = async (_id, _input, _creatorId, _now, _seriesId, commit) => {
    const saved = await commit();

    if (dropOnce) {
      dropOnce = false;
      throw new Error("reply dropped after commit");
    }

    return saved;
  };

  const lost = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: single,
    key: singleKey,
  }));

  assert.equal(lost.kind, "unknown_commit");
  h.hooks.onCreate = undefined;

  const createsBefore = h.counts.createCalls.length;
  const beforeSingle = h.snapshotWrites();

  const recoveredSingle = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: single,
    key: singleKey,
  }));

  assert.equal(recoveredSingle.kind, "applied");
  assert.equal(recoveredSingle.decision.eventId, singleId);
  assert.deepEqual(recoveredSingle.decision.eventIds, [singleId]);
  assert.equal(h.counts.createCalls.length, createsBefore);
  assert.deepEqual(h.snapshotWrites(), beforeSingle);

  const recoveredAtExact = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: single,
    key: singleKey,
    source: "website",
    now: FUTURE_START,
    requireOfficer: true,
  }));

  assert.equal(recoveredAtExact.kind, "applied");

  const recoveredOffset = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: { ...single, startsAt: "2026-11-09T19:00:00-06:00", endsAt: "2026-11-09T21:00:00-06:00" },
    key: singleKey,
  }));

  assert.equal(recoveredOffset.kind, "applied");

  const edited = await h.ensureInstance(singleId).object.edit(generalInput({ title: "Edited Meeting" }), 1, NOW);

  assert.ok("event" in edited);
  const signedUp = await h.ensureInstance(singleId).object.signup(MEMBER, "Member One", "attending", NOW, [MEMBER_ROLE]);

  assert.ok("event" in signedUp);
  const beforeEditedRecovery = h.snapshotWrites();

  const recoveredAfterEdit = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: single,
    key: singleKey,
  }));

  assert.equal(recoveredAfterEdit.kind, "applied");
  assert.equal(recoveredAfterEdit.event.title, "Edited Meeting");
  assert.equal(recoveredAfterEdit.event.version, 3);
  assert.equal(recoveredAfterEdit.event.attendees.length, 1);
  assert.deepEqual(h.snapshotWrites(), beforeEditedRecovery);

  const rejectedEditedInput = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: generalInput({ title: "Edited Meeting" }),
    key: singleKey,
  }));

  assert.equal(rejectedEditedInput.kind, "refused");
  assert.equal(rejectedEditedInput.decision.status, 409);
  assert.equal(rejectedEditedInput.decision.reason, "key_conflict");

  const repeatKey = "recover-repeat-key-01";
  const repeat = generalInput({ repeat: { frequency: "weekly", interval: 1, count: 3 } });

  const createdRepeat = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: repeat,
    key: repeatKey,
  }));

  assert.equal(createdRepeat.kind, "applied");
  const repeatCreatesBefore = h.counts.createCalls.length;
  const beforeRepeat = h.snapshotWrites();

  const recoveredRepeat = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: repeat,
    key: repeatKey,
  }));

  assert.equal(recoveredRepeat.kind, "applied");
  assert.deepEqual(recoveredRepeat.decision.eventIds, createdRepeat.decision.eventIds);
  assert.equal(h.counts.createCalls.length, repeatCreatesBefore);
  assert.deepEqual(h.snapshotWrites(), beforeRepeat);

  const weeklyKey = "recover-weekly-key-01";
  const seriesId = await eventCreateSeriesId(OFFICER, weeklyKey);
  const week0Id = await eventCreateSeriesOccurrenceId(seriesId, 0);
  const week1Id = await eventCreateSeriesOccurrenceId(seriesId, 1);

  const createdWeekly = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(createdWeekly.kind, "applied");
  const weeklyCreatesBefore = h.counts.createCalls.length;
  const beforeWeekly = h.snapshotWrites();

  const recoveredWeekly = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(recoveredWeekly.kind, "applied");
  assert.equal(recoveredWeekly.decision.eventId, week0Id);
  assert.deepEqual(recoveredWeekly.decision.eventIds, [week0Id]);
  assert.equal(recoveredWeekly.decision.seriesId, seriesId);
  assert.equal(h.counts.createCalls.length, weeklyCreatesBefore);
  assert.deepEqual(h.snapshotWrites(), beforeWeekly);
  assert.equal(h.instances.has(week1Id), false, "recovery must not create week 1 even inside horizon");
});

test("website, Activity, Discord, installer, chat, and createGuildRun with postAt recover and preserve transport rules", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();

  t.after(() => h.close());

  const webSession = await h.createWebSession(OFFICER);
  const actSession = await h.createActivitySession(MEMBER);
  const addonKey = await h.installKey(MEMBER);

  const webCreate = (now: string) => run(h.env, handleEventRequest(new Request("https://tiger.test/events/api/raids", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://tiger.test",
      Cookie: `tt_event_session=${webSession.token}`,
      "X-CSRF-Token": webSession.csrf,
      "Idempotency-Key": "web-recover-raid-01",
    },
    body: JSON.stringify({ title: "Karazhan", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago", size: 10 }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(now)));

  const webFirst = await webCreate(NOW);

  assert.equal(webFirst?.status, 201);
  const webBody = Schema.decodeUnknownSync(eventBodySchema)(await webFirst?.json());
  const beforeWeb = h.snapshotWrites();
  const webRetry = await webCreate(AFTER_START);

  assert.equal(webRetry?.status, 201);
  const webRetryBody = Schema.decodeUnknownSync(eventBodySchema)(await webRetry?.json());

  assert.equal(webRetryBody.id, webBody.id);
  assert.equal(webRetryBody.organizerName, "Officer One");
  assert.deepEqual(h.snapshotWrites(), beforeWeb);

  h.hooks.onPeek = async () => { throw new Error("peek rpc down"); };

  const web503 = await webCreate(AFTER_START);

  assert.equal(web503?.status, 503);
  h.hooks.onPeek = undefined;

  const actCreate = (now: string) => runPrepared(h.env, prepareActivityRequest(new Request("https://tiger.test/activity/events/api/dungeons", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${BOT}.discordsays.com`,
      Authorization: `Bearer ${actSession.token}`,
      "X-CSRF-Token": actSession.csrf,
      "Idempotency-Key": "act-recover-dung-01",
    },
    body: JSON.stringify({ title: "Deadmines", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(now)));

  assert.equal((await actCreate(NOW))?.status, 201);
  assert.equal((await actCreate(AFTER_START))?.status, 201);

  const cmdId = snowflakeAt("2026-11-02T18:05:00.000Z");

  const runCmd = (now: string) => run((h.makeCommandContext(now)).env, handleEventCommand({
    id: cmdId,
    actorId: OFFICER,
    token: "tok",
    channelId: EVENTS_CHANNEL,
    guildId: GUILD,
    name: "event",
    path: ["event"],
    values: new Map([["title", "Party"], ["start", "2026-11-09T19:00"], ["end", "2026-11-09T21:00"], ["channel", EVENTS_CHANNEL]]),
    users: {},
  }, h.makeCommandContext(now)));

  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await (await runCmd(NOW))?.json()).data.content ?? "", /^Event created\./u);
  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await (await runCmd(AFTER_START))?.json()).data.content ?? "", /^Event created\./u);

  const openingId = snowflakeAt("2026-11-10T00:50:00.000Z");
  const opened = Schema.decodeUnknownSync(interactionReplySchema)(await (await openDungeonForm(MEMBER, openingId, SECRET)).json());
  const customId = opened.data.custom_id ?? assert.fail("missing modal custom_id");

  const runModal = (now: string) => runPrepared((h.makeCommandContext(now)).env, prepareDungeonComponent({
    id: snowflakeAt(now),
    type: 5,
    actorId: MEMBER,
    token: "tok",
    channelId: LFG_CHANNEL,
    guildId: GUILD,
    customId,
    values: new Map([["dungeon", "Stockades"], ["start", "2026-11-09T19:00"], ["notes", ""]]),
    selectedValues: [],
    selected: new Map([["duration", ["120"]]]),
    messageId: null,
  }, h.makeCommandContext(now)));

  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await (await runModal("2026-11-10T00:55:00.000Z")).json()).data.content ?? "", /^Run created\./u);
  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await (await runModal("2026-11-10T01:05:00.000Z")).json()).data.content ?? "", /^Run created\./u);

  const addonPayload = JSON.stringify({
    command_id: "cmd-recover-addon-1",
    op: "create",
    kind: "dungeon",
    title: "Shadowfang",
    date: "2026-11-09",
    time: "19:00",
    time_zone: "America/Chicago",
    duration_minutes: 120,
  });

  const addonEventId = await eventCreateOccurrenceId(MEMBER, "addon:cmd-recover-addon-1", 0);
  let dropAddon = true;

  h.hooks.onCreate = async (_id, _input, _creatorId, _now, _seriesId, commit) => {
    const saved = await commit();

    if (dropAddon) {
      dropAddon = false;
      throw new Error("addon rpc dropped");
    }

    return saved;
  };

  const addonLost = await run(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.30" },
    body: addonPayload,
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())));

  assert.equal(addonLost.status, 503);
  h.hooks.onCreate = undefined;

  h.hooks.onPeek = async () => { throw new Error("addon peek down"); };

  const addonPeekDown = await run(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.31" },
    body: addonPayload,
  }), h.env, AFTER_START, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())));

  assert.equal(addonPeekDown.status, 503);
  h.hooks.onPeek = undefined;

  const addonRetry = Schema.decodeUnknownSync(calendarReplySchema)(await (await run(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.32" },
    body: addonPayload,
  }), h.env, AFTER_START, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())))).json());

  assert.deepEqual([addonRetry.outcome, addonRetry.result, addonRetry.event_id], ["applied", "created", addonEventId]);

  const chatArgs = JSON.stringify({ kind: "dungeon", title: "Blackfathom", date: "2026-11-09", time: "19:00" });

  const runChat = async (now: string) => {
    const tool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now, requestId: "req-rec-1" }))).find(item => item.definition.function.name === "create_run");

    assert.ok(tool !== undefined);

    return runPure(tool.run(chatArgs, { id: "c1" }));
  };

  const chatFirst = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runChat(NOW)));

  assert.equal(chatFirst.outcome, "created");

  h.hooks.onPeek = async () => { throw new Error("chat peek down"); };

  await assert.rejects(runChat(AFTER_START), /chat peek down/u);
  h.hooks.onPeek = undefined;

  const chatRetry = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runChat(AFTER_START)));

  assert.equal(chatRetry.outcome, "created");
  assert.equal(chatRetry.run?.eventId, chatFirst.run?.eventId);

  const postDraft = {
    kind: "event" as const,
    title: "Scheduled Meeting",
    date: "2026-11-09",
    time: "19:00",
    postAt: { date: "2026-11-09", time: "18:00" },
  };

  const postFirst = await run(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), postDraft, "chat-post-at-key", NOW, "chat"));

  assert.ok("event" in postFirst);
  assert.equal(postFirst.event.organizerName, undefined);
  const postRetry = await run(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), postDraft, "chat-post-at-key", AFTER_START, "chat"));

  assert.ok("event" in postRetry);
  assert.equal(postRetry.event.id, postFirst.event.id);

  const postMismatch = await run(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), { ...postDraft, postAt: { date: "2026-11-09", time: "18:30" } }, "chat-post-at-key", AFTER_START, "chat"));

  assert.ok("error" in postMismatch);
  assert.equal(postMismatch.status, 409);

  const postNewPast = await run(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), postDraft, "chat-post-at-new-key", AFTER_START, "chat"));

  assert.deepEqual(postNewPast, { error: "Choose a future post time. To post the card now, ask for the card to post now.", status: 400 });

  const postAfterStart = await run(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), { ...postDraft, postAt: { date: "2026-11-09", time: "20:00" } }, "chat-post-at-bad-key", AFTER_START, "chat"));

  assert.deepEqual(postAfterStart, { error: "The post time must be before the start of the event.", status: 400 });
});

test("negative controls reject new requests, mismatches, deletions, moved channels, access loss, and propagate LeaseLost", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();

  t.after(() => h.close());

  const channels = [{ id: EVENTS_CHANNEL, name: "events", canManageThreads: true }];

  const fresh = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    input: generalInput(),
    key: "brand-new-past-key",
  }));

  assert.equal(fresh.kind, "refused");
  assert.equal(fresh.decision.status, 400);
  assert.equal(fresh.decision.message, "Choose a future start time.");
  assert.equal(h.counts.channelFetches, 0);
  assert.equal(h.counts.createCalls.length, 0);

  const key = "neg-single-key-0001";
  const eventId = await eventCreateOccurrenceId(OFFICER, key, 0);
  const input = generalInput({ createThread: true });

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input, key, source: "website", now: NOW, requireOfficer: true }))).kind, "applied");

  const otherActor = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OTHER_MEMBER,
    verifiedMember: makeActor({ memberId: OTHER_MEMBER }),
    input,
    key,
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  assert.equal(otherActor.kind, "refused");
  assert.equal(otherActor.decision.status, 400);
  assert.equal(h.counts.channelFetches, 0);

  const diffStart = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: generalInput({ createThread: true, startsAt: "2026-11-10T01:30:00.000Z" }),
    key,
  }));

  assert.equal(diffStart.kind, "refused");
  assert.equal(diffStart.decision.status, 409);
  assert.equal(diffStart.decision.reason, "key_conflict");

  const demoted = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor({ canManage: false, roles: [MEMBER_ROLE] }),
    input,
    key,
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  assert.equal(demoted.kind, "refused");
  assert.equal(demoted.decision.status, 403);

  h.state.hideEventsChannel = true;

  const lostChannel = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    input,
    key,
  }));

  assert.equal(lostChannel.kind, "refused");
  assert.equal(lostChannel.decision.status, 403);
  assert.equal("event" in lostChannel, false);

  const lostChannelConflict = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    input: generalInput({ createThread: true, title: "Other" }),
    key,
  }));

  assert.equal(lostChannelConflict.kind, "refused");
  assert.equal(lostChannelConflict.decision.status, 403);
  h.state.hideEventsChannel = false;

  h.state.channelsFail = true;
  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input, key, source: "website", now: AFTER_START, requireOfficer: true }))).kind, "unavailable_evidence");
  h.state.channelsFail = false;

  h.state.botCanManageThreads = false;

  const noThreads = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels: [{ id: EVENTS_CHANNEL, name: "events", canManageThreads: false }],
    input,
    key,
  }));

  assert.equal(noThreads.kind, "refused");
  assert.equal(noThreads.decision.status, 403);
  h.state.botCanManageThreads = true;

  const outsider = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OUTSIDER,
    input,
    key,
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  assert.equal(outsider.kind, "refused");
  assert.equal(outsider.decision.status, 403);

  h.state.membershipStatus = 503;

  const memberDown = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    input,
    key,
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  assert.equal(memberDown.kind, "unavailable_evidence");
  assert.equal(memberDown.decision.reason, "membership");
  h.state.membershipStatus = 200;

  h.state.rolesFail = true;
  const roleKey = "neg-role-key-000001";
  const roleInput = generalInput({ requiredRoleIds: [ASSIGNABLE_ROLE] });

  assert.ok("event" in await h.ensureInstance(await eventCreateOccurrenceId(OFFICER, roleKey, 0)).object.create(await eventCreateOccurrenceId(OFFICER, roleKey, 0), roleInput, OFFICER, NOW));

  const settingsDown = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: roleInput,
    key: roleKey,
  }));

  assert.equal(settingsDown.kind, "unavailable_evidence");
  assert.equal(settingsDown.decision.reason, "settings");
  h.state.rolesFail = false;

  h.state.omitPeekCreate = true;
  const readsBeforeLegacy = h.counts.readCalls.length;

  const legacyMissing = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    input,
    key: "legacy-missing-key",
  }));

  assert.equal(legacyMissing.kind, "unavailable_evidence");
  assert.equal(legacyMissing.decision.reason, "owner_lookup");

  const legacyExisting = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input,
    key,
  }));

  assert.equal(legacyExisting.kind, "unavailable_evidence");
  assert.equal(legacyExisting.decision.reason, "owner_lookup");
  assert.equal(h.counts.readCalls.length, readsBeforeLegacy);
  h.state.omitPeekCreate = false;

  const entry = h.ensureInstance(eventId);
  const originalSnap = Schema.decodeUnknownSync(snapshotRowSchema)(entry.db.prepare("SELECT snapshot FROM event_state WHERE id = 1").get()).snapshot;
  const parsedSnap = decodeEventSnapshot(JSON.parse(originalSnap));

  for (const mutation of [
    { channelId: LFG_CHANNEL },
    { creatorId: OTHER_MEMBER },
    { id: "ffffffffffffffff" },
    { seriesId: "0123456789abcdef" },
  ]) {
    entry.db.prepare("UPDATE event_state SET snapshot = ? WHERE id = 1").run(JSON.stringify({ ...parsedSnap, ...mutation }));

    const bad = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
      ...officerWebsiteRequest(AFTER_START),
      channels,
      input,
      key,
    }));

    assert.equal(bad.kind, "refused", `expected refusal for ${JSON.stringify(mutation)}`);
    assert.equal(bad.decision.status, 409);
    assert.equal(bad.decision.reason, "key_conflict");
  }

  entry.db.prepare("UPDATE event_state SET snapshot = ? WHERE id = 1").run(originalSnap);

  for (const delState of ["pending", "complete"] as const) {
    entry.db.prepare("INSERT OR REPLACE INTO event_deletion (id, state) VALUES (1, ?)").run(delState);

    const gone = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
      ...officerWebsiteRequest(AFTER_START),
      channels,
      input,
      key,
    }));

    assert.equal(gone.kind, "refused");
    assert.equal(gone.decision.status, 410);
    assert.equal(gone.decision.reason, "gone");
  }

  entry.db.prepare("DELETE FROM event_deletion").run();

  h.hooks.onGetByName = () => { throw new LeaseLost("lease getByName"); };

  await assert.rejects(run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input, key, source: "chat", now: AFTER_START, requireOfficer: true })), LeaseLost);
  h.hooks.onGetByName = undefined;

  h.hooks.onPeek = async () => { throw new LeaseLost("lease peek"); };

  await assert.rejects(run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input, key, source: "chat", now: AFTER_START, requireOfficer: true })), LeaseLost);
  h.hooks.onPeek = undefined;

  h.hooks.onDbFirst = () => { throw new LeaseLost("lease db"); };

  await assert.rejects(run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: raidInput(), key: "weekly-lease", source: "chat", now: AFTER_START, requireOfficer: false, weekly: { until: null } })), LeaseLost);
  h.hooks.onDbFirst = undefined;

  h.hooks.onPeek = async () => ({
    event: { ...generalInput({ createThread: true }), id: "eeeeeeeeeeeeeeee", creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] },
  });
  await assert.rejects(run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input, key, source: "website", now: AFTER_START, requireOfficer: true })), /different event/u);
  h.hooks.onPeek = undefined;

  const noPeekServices = Context.make(EventCreateRequest, {
    source: "website" as const,
    requireOfficer: false,
    channelConfig: { officialRaidsChannelId: RAID_CHANNEL, optionalRaidsChannelId: OPTIONAL_CHANNEL },
  }).pipe(
    Context.add(RequestTime, { now: AFTER_START }),
    Context.add(EventCreateAccess, {
      authorize: () => Effect.succeed({
        actor: makeActor(),
        requireOwner: () => Effect.succeed({
          prepareOccurrences: () => Effect.succeed([{ commit: () => Effect.die(new Error("commit must not run")) }]),
          startSeries: () => Effect.die(new Error("startSeries must not run")),
        }),
        loadChannels: () => Effect.die(new Error("channels must not run")),
        checkSettings: () => Effect.die(new Error("settings must not run")),
      }),
    }),
  );

  const noPeekSingle = await invoke(eventCreate, { key: "k", kind: "general", unofficial: false, optional: false, startsAt: FUTURE_START, channelId: EVENTS_CHANNEL, weekly: null }, noPeekServices);

  assert.equal(noPeekSingle.outcome, "unavailable_evidence");
  assert.equal(noPeekSingle.reason, "owner_lookup");

  const noPeekWeekly = await invoke(eventCreate, { key: "k", kind: "raid", unofficial: false, optional: false, startsAt: FUTURE_START, channelId: RAID_CHANNEL, weekly: { until: null } }, noPeekServices);

  assert.equal(noPeekWeekly.outcome, "unavailable_evidence");
  assert.equal(noPeekWeekly.reason, "owner_lookup");

  const wrongSeriesServices = Context.make(EventCreateRequest, {
    source: "website" as const,
    requireOfficer: false,
    channelConfig: { officialRaidsChannelId: RAID_CHANNEL, optionalRaidsChannelId: OPTIONAL_CHANNEL },
  }).pipe(
    Context.add(RequestTime, { now: AFTER_START }),
    Context.add(EventCreateAccess, {
      authorize: () => Effect.succeed({
        actor: makeActor(),
        requireOwner: () => Effect.succeed({
          prepareOccurrences: () => Effect.die(new Error("unused")),
          startSeries: () => Effect.die(new Error("unused")),
          peekSeries: req => Effect.succeed({
            event: { id: req.firstEventId, kind: "raid", version: 1, status: "published", channelId: RAID_CHANNEL, creatorId: OFFICER, seriesId: "abcdef0123456789" } satisfies EventCreateSnapshot,
          }),
        }),
        loadChannels: () => Effect.succeed([{ id: RAID_CHANNEL, name: "official-raids" }]),
        checkSettings: () => Effect.void,
      }),
    }),
  );

  const badSeries = await invoke(eventCreate, { key: "k", kind: "raid", unofficial: false, optional: false, startsAt: FUTURE_START, channelId: RAID_CHANNEL, weekly: { until: null } }, wrongSeriesServices);

  assert.equal(badSeries.outcome, "refused");
  assert.equal(badSeries.reason, "key_conflict");
});

test("repeat and weekly edge cases never create missing items and classify partial, pending, cancelled, and conflict states", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();

  t.after(() => h.close());

  const channels = [
    { id: EVENTS_CHANNEL, name: "events", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
  ];

  const repeatKey = "partial-repeat-key-1";
  const id0 = await eventCreateOccurrenceId(OFFICER, repeatKey, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, repeatKey, 1);
  const repeat = generalInput({ repeat: { frequency: "weekly", interval: 1, count: 3 } });

  h.hooks.onCreate = async (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === id1) throw new Error("second failed");

    return commit();
  };

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: repeat, key: repeatKey, source: "website", now: NOW, requireOfficer: true }))).kind, "partial_commit");
  h.hooks.onCreate = undefined;

  const createsBefore = h.counts.createCalls.length;
  const writesBefore = h.snapshotWrites();

  const partialPast = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: repeat,
    key: repeatKey,
  }));

  assert.equal(partialPast.kind, "partial_commit");
  assert.deepEqual(partialPast.decision.committedEventIds, [id0]);
  assert.equal(partialPast.decision.failedIndex, 1);
  assert.equal(partialPast.decision.failedEventId, id1);
  assert.equal(partialPast.decision.totalCount, 3);
  assert.equal(partialPast.decision.failureKind, "refused");
  assert.equal(partialPast.decision.refusalStatus, 400);
  assert.equal(partialPast.decision.refusalReason, "invalid");
  assert.equal(h.counts.createCalls.length, createsBefore);
  assert.deepEqual(h.snapshotWrites(), writesBefore);

  const partialHttp = await run(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": repeatKey },
    body: JSON.stringify(repeat),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), AFTER_START, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(partialHttp.status, 400);

  h.state.hideEventsChannel = true;

  const partialLostAccess = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    input: repeat,
    key: repeatKey,
  }));

  assert.equal(partialLostAccess.kind, "refused");
  assert.equal(partialLostAccess.decision.status, 403);
  h.state.hideEventsChannel = false;

  h.hooks.onPeek = async (id, peek) => (id === id1 ? { error: "This request key was already used for another event.", status: 409 } : peek());
  const partialConflict = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: repeat, key: repeatKey, source: "website", now: AFTER_START, requireOfficer: true }));

  assert.equal(partialConflict.kind, "partial_commit");
  assert.equal(partialConflict.decision.refusalStatus, 409);
  assert.equal(partialConflict.decision.refusalReason, "key_conflict");

  h.hooks.onPeek = async (id, peek) => {
    if (id === id1) throw new Error("second peek down");

    return peek();
  };

  const partialUnavailable = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: repeat, key: repeatKey, source: "website", now: AFTER_START, requireOfficer: true }));

  assert.equal(partialUnavailable.kind, "partial_commit");
  assert.equal(partialUnavailable.decision.failureKind, "unavailable_evidence");
  h.hooks.onPeek = undefined;

  const diffCount = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(AFTER_START),
    channels,
    input: generalInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }),
    key: repeatKey,
  }));

  assert.equal(diffCount.kind, "refused");
  assert.equal(diffCount.decision.status, 409);

  const weeklyFresh = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    input: raidInput(),
    key: "fresh-weekly-past",
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(weeklyFresh.kind, "refused");
  assert.equal(weeklyFresh.decision.status, 400);

  const weeklyKey = "edge-weekly-key-001";
  const seriesId = await eventCreateSeriesId(OFFICER, weeklyKey);
  const week0Id = await eventCreateSeriesOccurrenceId(seriesId, 0);

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }))).kind, "applied");

  const asSingle = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
  }));

  assert.equal(asSingle.kind, "refused");
  assert.equal(asSingle.decision.status, 400);

  const wrongUntil = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(wrongUntil.kind, "refused");
  assert.equal(wrongUntil.decision.status, 409);
  assert.equal(wrongUntil.decision.reason, "key_conflict");

  const wrongTitle = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput({ title: "Gruul" }),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(wrongTitle.kind, "refused");
  assert.equal(wrongTitle.decision.status, 409);

  h.database.prepare("UPDATE event_series SET creator_id = ? WHERE id = ?").run(OTHER_MEMBER, seriesId);

  const wrongSeriesCreator = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(wrongSeriesCreator.kind, "refused");
  assert.equal(wrongSeriesCreator.decision.status, 409);
  h.database.prepare("UPDATE event_series SET creator_id = ? WHERE id = ?").run(OFFICER, seriesId);

  await h.ensureInstance(week0Id).object.transition("cancelled", NOW);
  h.database.prepare("UPDATE event_series SET status = 'cancelled' WHERE id = ?").run(seriesId);

  const cancelledWithWeek0 = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(cancelledWithWeek0.kind, "applied");
  assert.equal(cancelledWithWeek0.event.status, "cancelled");

  const pendingKey = "pending-weekly-key-1";
  const pendingSeriesId = await eventCreateSeriesId(OFFICER, pendingKey);
  const pendingWeek0 = await eventCreateSeriesOccurrenceId(pendingSeriesId, 0);

  h.database.prepare("INSERT INTO event_series (id, creator_id, input_json, until_date, next_index, status, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, 'active', ?, ?)")
    .run(pendingSeriesId, OFFICER, JSON.stringify(raidInput()), NOW, NOW);

  const pendingCreates = h.counts.createCalls.length;
  const pendingWrites = h.snapshotWrites();

  const pending = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: pendingKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(pending.kind, "unknown_commit");
  assert.equal(pending.decision.mode, "weekly");
  assert.equal(pending.decision.seriesId, pendingSeriesId);
  assert.equal(h.counts.createCalls.length, pendingCreates);
  assert.deepEqual(h.snapshotWrites(), pendingWrites);

  h.state.hideRaidChannel = true;

  const pendingLostAccess = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    input: raidInput(),
    key: pendingKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(pendingLostAccess.kind, "refused");
  assert.equal(pendingLostAccess.decision.status, 403);
  h.state.hideRaidChannel = false;

  assert.ok(h.env.EVENT_OBJECT);
  await run(h.env.DB, runEventSeriesMaintenance(h.env.EVENT_OBJECT, AFTER_START));
  assert.equal(h.counts.createCalls.includes(pendingWeek0), false, "maintenance must skip the missed first week");
  const nextWeek = await eventCreateSeriesOccurrenceId(pendingSeriesId, 1);

  assert.equal(h.counts.createCalls.includes(nextWeek), true, "the next future week stays on schedule");
  h.database.prepare("UPDATE event_series SET status = 'cancelled' WHERE id = ?").run(pendingSeriesId);

  const cancelledNoWeek0 = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: pendingKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(cancelledNoWeek0.kind, "refused");
  assert.equal(cancelledNoWeek0.decision.status, 404);
  assert.equal(h.instances.get(pendingWeek0)?.object ? await h.ensureInstance(pendingWeek0).object.read() : null, null);

  h.hooks.onDbFirst = () => { throw new Error("d1 select failed"); };

  const d1Down = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: raidInput(), key: weeklyKey, source: "website", now: AFTER_START, requireOfficer: false, weekly: { until: "2026-12-01" } }));

  assert.equal(d1Down.kind, "unavailable_evidence");
  assert.equal(d1Down.decision.reason, "owner_lookup");
  h.hooks.onDbFirst = undefined;
});

test("EventObject.peekCreate and EventStore.peekCreate are strictly read-only and preserve organizerName and legacy seeded optional", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    h.close();
  });

  globalThis.fetch = async (...args) => {
    fetchCalls += 1;

    return originalFetch(...args);
  };

  const quietId = "1111111111111111";
  const quietInput = raidInput();
  const quietObj = h.ensureInstance(quietId).object;

  assert.ok("event" in await quietObj.create(quietId, quietInput, OFFICER, NOW, undefined, true));
  const beforeQuiet = { ...h.snapshotWrites(), d1Reads: h.counts.d1Reads, fetchCalls };
  const quietHit = await quietObj.peekCreate(quietId, quietInput, OFFICER);

  assert.ok(quietHit !== null && "event" in quietHit);
  assert.equal(quietHit.event.organizerName, null);
  assert.deepEqual({ ...h.snapshotWrites(), d1Reads: h.counts.d1Reads, fetchCalls }, beforeQuiet);

  const legacyId = "2222222222222222";
  const { optional: _omitOptional, ...rawLegacy } = raidInput();
  const legacyInput = decodeEventInput(rawLegacy);
  const legacyObj = h.ensureInstance(legacyId).object;

  assert.ok("event" in await legacyObj.create(legacyId, legacyInput, OFFICER, NOW));
  h.database.prepare("UPDATE raids SET is_optional = 1 WHERE event_id = ?").run(legacyId);
  const beforeLegacy = { ...h.snapshotWrites(), fetchCalls };
  const legacyHit = await legacyObj.peekCreate(legacyId, legacyInput, OFFICER);

  assert.ok(legacyHit !== null && "event" in legacyHit);
  assert.equal(legacyHit.event.optional, true);
  assert.deepEqual({ ...h.snapshotWrites(), fetchCalls }, beforeLegacy);

  const emptyId = "3333333333333333";
  const emptyObj = h.ensureInstance(emptyId).object;
  const beforeMiss = { ...h.snapshotWrites(), d1Reads: h.counts.d1Reads, fetchCalls };

  assert.equal(await emptyObj.peekCreate(emptyId, quietInput, OFFICER), null);
  assert.deepEqual({ ...h.snapshotWrites(), d1Reads: h.counts.d1Reads, fetchCalls }, beforeMiss);

  const storeDb = new DatabaseSync(":memory:");

  t.after(() => storeDb.close());
  const store = new EventStore(sqliteEventSql(storeDb));
  const input = generalInput();

  assert.equal(store.peekCreate("4444444444444444", input, OFFICER), null);
  assert.ok("event" in store.create("4444444444444444", input, OFFICER, NOW, "aaaaaaaaaaaaaaaa"));

  const storeHit = store.peekCreate("4444444444444444", input, OFFICER, "aaaaaaaaaaaaaaaa");

  assert.ok(storeHit !== null && "event" in storeHit);
  assert.deepEqual(store.peekCreate("4444444444444444", input, OFFICER), { error: "This request key was already used for another event.", status: 409 });
  assert.deepEqual(store.peekCreate("4444444444444444", input, OTHER_MEMBER, "aaaaaaaaaaaaaaaa"), { error: "This request key was already used for another event.", status: 409 });
  assert.deepEqual(store.peekCreate("5555555555555555", input, OFFICER, "aaaaaaaaaaaaaaaa"), { error: "This request key was already used for another event.", status: 409 });
  assert.deepEqual(store.peekCreate("4444444444444444", generalInput({ title: "Different" }), OFFICER, "aaaaaaaaaaaaaaaa"), { error: "This request key was already used for another event.", status: 409 });
});

test("post-start recovery routes through eventCreate.handler, stops malformed input early, and isolates concurrent snapshots and causes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const h = await openHarness();

  t.after(() => h.close());

  const channels = [
    { id: EVENTS_CHANNEL, name: "events", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
  ];

  const actorSingle = makeActor({ displayName: "Recover Single", roles: [OFFICER_ROLE, ASSIGNABLE_ROLE] });
  const actorWeekly = makeActor({ displayName: "Recover Weekly", roles: [OFFICER_ROLE], canManageRosters: false });

  const singleKey = "rec-pin-single-01";
  const singleId = await eventCreateOccurrenceId(OFFICER, singleKey, 0);
  const singleInput = generalInput({ title: "Original Single", description: "Keep full description" });

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorSingle, channels, input: singleInput, key: singleKey, source: "website", now: NOW, requireOfficer: true }))).kind, "applied");

  const repeatKey = "rec-pin-repeat-01";
  const repeatId0 = await eventCreateOccurrenceId(OFFICER, repeatKey, 0);
  const repeatId1 = await eventCreateOccurrenceId(OFFICER, repeatKey, 1);
  const repeatInput = generalInput({ title: "Original Repeat", repeat: { frequency: "weekly", interval: 1, count: 2 } });

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorSingle, channels, input: repeatInput, key: repeatKey, source: "website", now: NOW, requireOfficer: true }))).kind, "applied");

  const weeklyKey = "rec-pin-weekly-01";
  const seriesId = await eventCreateSeriesId(OFFICER, weeklyKey);
  const week0Id = await eventCreateSeriesOccurrenceId(seriesId, 0);
  const weeklyInput = raidInput({ title: "Original Weekly" });

  assert.equal((await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorWeekly, channels, input: weeklyInput, key: weeklyKey, source: "website", now: NOW, requireOfficer: false, weekly: { until: "2026-12-01" } }))).kind, "applied");

  const writesBefore = h.snapshotWrites();
  const peeksBefore = h.counts.peekCalls.length;
  const readsBefore = h.counts.readCalls.length;

  const malformed = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actorSingle,
    channels,
    input: singleInput,
    key: "   ",
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  assert.equal(malformed.kind, "invalid");
  assert.equal(h.counts.peekCalls.length, peeksBefore);

  const errPeek = new Error("concurrent-peek-failure");
  const repeatSecondPeek = deferred();
  const releaseRepeatSecond = deferred();
  const failPeekKey = "rec-pin-fail-0001";
  const failPeekId = await eventCreateOccurrenceId(OFFICER, failPeekKey, 0);

  h.hooks.onPeek = async (id, peek) => {
    if (id === repeatId1) {
      repeatSecondPeek.resolve();
      await releaseRepeatSecond.promise;
    }

    if (id === failPeekId) throw errPeek;

    return peek();
  };

  const repeatPromise = run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actorSingle,
    channels,
    input: repeatInput,
    key: repeatKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: true,
  }));

  await repeatSecondPeek.promise;

  const [singleRec, weeklyRec, peekFail, freshPast] = await Promise.all([
    run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorSingle, channels, input: singleInput, key: singleKey, source: "website", now: AFTER_START, requireOfficer: true })),
    run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorWeekly, channels, input: weeklyInput, key: weeklyKey, source: "website", now: AFTER_START, requireOfficer: false, weekly: { until: "2026-12-01" } })),
    run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorSingle, channels, input: singleInput, key: failPeekKey, source: "website", now: AFTER_START, requireOfficer: true })),
    run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorSingle, channels, input: singleInput, key: "rec-pin-fresh-001", source: "website", now: AFTER_START, requireOfficer: true })),
  ]);

  releaseRepeatSecond.resolve();
  const repeatRec = await repeatPromise;

  assert.deepEqual(h.snapshotWrites(), writesBefore);
  assert.equal(h.counts.readCalls.length, readsBefore);

  assert.equal(singleRec.kind, "applied");
  assert.equal(singleRec.actor, actorSingle);
  assert.equal(singleRec.event.id, singleId);
  assert.equal(singleRec.event.description, "Keep full description");

  assert.equal(repeatRec.kind, "applied");
  assert.equal(repeatRec.actor, actorSingle);
  assert.equal(repeatRec.event.id, repeatId0);
  assert.deepEqual(repeatRec.decision.eventIds, [repeatId0, repeatId1]);

  assert.equal(weeklyRec.kind, "applied");
  assert.equal(weeklyRec.actor, actorWeekly);
  assert.equal(weeklyRec.event.id, week0Id);
  assert.equal(weeklyRec.event.seriesId, seriesId);

  assert.equal(peekFail.kind, "unavailable_evidence");
  assert.ok(peekFail.cause !== undefined && !(peekFail.cause instanceof Error) && peekFail.cause.kind === "owner");
  assert.equal(peekFail.cause.cause, errPeek);
  assert.equal("cause" in peekFail.decision, false);

  assert.equal(freshPast.kind, "refused");
  assert.equal(freshPast.decision.status, 400);
  assert.equal("cause" in freshPast, false);

  h.hooks.onPeek = undefined;
  const errDb = new Error("weekly-recovery-db-fault");

  h.hooks.onDbFirst = () => { throw errDb; };

  const weeklyDbFail = await run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actorWeekly,
    channels,
    input: weeklyInput,
    key: weeklyKey,
    source: "website",
    now: AFTER_START,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  h.hooks.onDbFirst = undefined;
  assert.equal(weeklyDbFail.kind, "unavailable_evidence");
  assert.ok(weeklyDbFail.cause !== undefined && !(weeklyDbFail.cause instanceof Error) && weeklyDbFail.cause.kind === "store");
  assert.ok(weeklyDbFail.cause.error instanceof D1Failed);
  assert.equal(weeklyDbFail.cause.error.operation, "event-series.readSeries");
  assert.equal(weeklyDbFail.cause.error.cause, errDb);
  assert.equal("cause" in weeklyDbFail.decision, false);

  const leaseError = new LeaseLost("recovery-peek-lease");

  h.hooks.onPeek = async () => { throw leaseError; };

  await assert.rejects(run(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actorSingle,
    channels,
    input: singleInput,
    key: singleKey,
    source: "chat",
    now: AFTER_START,
    requireOfficer: true,
  })), error => error === leaseError);
  h.hooks.onPeek = undefined;

  const confirmBoom = new Error("repeat-confirm-lease-fault");
  let confirmFaultArmed = false;

  const confirmFaultEnv = {
    ...h.env,
    DB: {
      ...h.env.DB,
      prepare: (query: string) => {
        if (confirmFaultArmed && query.includes("UPDATE event_repeat_creates")) throw confirmBoom;

        return h.env.DB.prepare(query);
      },
    },
  };

  h.hooks.onCreate = async (_id, _input, _creatorId, _now, _seriesId, commit) => {
    confirmFaultArmed = true;

    return commit();
  };

  const repeatConfirmFail = await run(confirmFaultEnv, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actorSingle,
    channels,
    input: { ...singleInput, repeat: { frequency: "weekly", interval: 1, count: 2 } },
    key: "repeat-confirm-op-retention-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  h.hooks.onCreate = undefined;
  assert.equal(repeatConfirmFail.kind, "partial_commit");
  assert.ok(repeatConfirmFail.cause !== undefined && !(repeatConfirmFail.cause instanceof Error) && repeatConfirmFail.cause.kind === "store");
  assert.ok(repeatConfirmFail.cause.error instanceof D1Failed);
  assert.equal(repeatConfirmFail.cause.error.operation, "event-repeat.confirmLease");
  assert.equal(repeatConfirmFail.cause.error.cause, confirmBoom);
});
