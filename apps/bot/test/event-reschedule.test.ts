import type { EditReceipt } from "../src/capabilities/event-edit-receipt.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadEventObject } from "./event-object-fixture.ts";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { looseStruct, nonNegativeInt } from "@tiger/core/schema";
import { openFixture } from "./core/addon-fixture.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { eventTools } from "../src/agent-events.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime, strictFields } from "../src/capabilities/contract.ts";
import {
  EVENT_RESCHEDULE_SOURCES,
  EventRescheduleAccess,
  EventRescheduleCommitUnknown,
  EventRescheduleDenied,
  EventRescheduleEvidenceUnavailable,
  EventRescheduleOwner,
  EventRescheduleRequest,
  eventReschedule,
  eventRescheduleContract,
  type AuthorizedEventReschedule,
  type EventRescheduleAccessRequest,
  type EventRescheduleEditRequest,
  type EventRescheduleOwnerResult,
  type EventReschedulePeekRequest,
  type EventReschedulePrepareRequest,
  type EventRescheduleSettingsRequest,
  type EventRescheduleSnapshot,
  type EventRescheduleSource,
  type PreparedEventReschedule,
} from "../src/capabilities/event-reschedule.ts";
import type {
  EditOperation as EventRescheduleOperation,
} from "../src/capabilities/event-edit-receipt.ts";
import { RescheduleInput } from "../src/capabilities/events-inputs.ts";
import type { EventActor } from "../src/events-access.ts";
import { dungeonOptions, decodeEventInput, roleOptions, type EventInput } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { runEventReschedule, type EventRescheduleEnv } from "../src/events-reschedule-action.ts";
import { EventStore, peekClearedPublishEdit, peekEventEdit, type EventEditCallOptions } from "../src/events-store.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, projectCapability as projection, runCapability as run } from "./run-effect.ts";
import { runOptional, effectTools } from "./bound-tools.ts";

const GUILD = "200000000000000001";

const LFG = "300000000000000001";

const RAID_CHANNEL = "300000000000000002";

const EVENTS_CHANNEL = "300000000000000004";

const BOT = "100000000000000001";

const OWNER = "400000000000000099";

const ORGANIZER = "400000000000000001";

const OTHER = "400000000000000002";

const OFFICER = "400000000000000009";

const OFFICER_ROLE = "500000000000000001";

const REQUIRED_ROLE = "500000000000000002";

const EVENT_ID = "abcdef0123456789";

const SECRET = "x".repeat(32);

const NOW = "2026-11-08T18:00:00.000Z";

const BASE_PERMS = [10n, 11n, 14n, 16n].reduce((mask, bit) => mask | (1n << bit), 0n);

const THREAD_PERMS = [34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n);

const ALL_PERMS = String(BASE_PERMS | THREAD_PERMS);

const NO_THREAD_PERMS = String(BASE_PERMS);

const addonReplySchema = Schema.Struct({
  outcome: Schema.Literals(["applied", "refused"]),
  reason: Schema.String,
  message: Schema.String,
  event_id: Schema.String,
  result: Schema.String,
});

const countSchema = Schema.Struct({ total: nonNegativeInt });

type EventObjectClass = typeof import("../src/events-object.ts").EventObject;

function countRows(db: DatabaseSync, query: string, ...params: (string | number | null)[]): number {
  return Schema.decodeUnknownSync(countSchema)(db.prepare(query).get(...params)).total;
}

function createEventObject(
  EventObject: EventObjectClass,
  db: ConstructorParameters<EventObjectClass>[1]["DB"],
  sql: ReturnType<typeof sqliteEventSql>,
  alarms: Partial<Pick<ConstructorParameters<EventObjectClass>[0]["storage"], "getAlarm" | "setAlarm" | "deleteAlarm">> = {},
) {
  return new EventObject(
    {
      waitUntil: () => undefined,
      storage: {
        get: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
        getAlarm: async () => null,
        setAlarm: async () => undefined,
        deleteAlarm: async () => undefined,
        transactionSync: closure => (sql.transactionSync === undefined ? closure() : sql.transactionSync(closure)),
        sql,
        ...alarms,
      },
    },
    {
      DB: db,
      FORM_SECRET: SECRET,
      DISCORD_BOT_TOKEN: "token",
      DISCORD_GUILD_ID: GUILD,
      DISCORD_APPLICATION_ID: "100000000000000001",
      DISCORD_CLIENT_SECRET: "synthetic-client-secret",
      PUBLIC_SITE_ORIGIN: "https://tigerteam.gg",
    },
  );
}

function actorOf(memberId: string, canManage = false): EventActor {
  return { memberId, displayName: "Synthetic Member", roles: canManage ? [OFFICER_ROLE] : [], canManage, isOwner: false };
}

function makeDungeon(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "dungeon",
    title: "Deadmines",
    startsAt: "2026-11-09T01:00:00.000Z",
    endsAt: "2026-11-09T02:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: LFG,
    status: "published",
    capacity: 5,
    options: dungeonOptions,
    reminderMinutes: [30],
    ...overrides,
  });
}

function makeRaid(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "raid",
    title: "Karazhan",
    startsAt: "2026-11-15T02:00:00.000Z",
    endsAt: "2026-11-15T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: RAID_CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    reminderMinutes: [30],
    ...overrides,
  });
}

function makeGeneral(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "general",
    title: "Guild Meeting",
    startsAt: "2026-11-12T01:00:00.000Z",
    endsAt: "2026-11-12T02:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: EVENTS_CHANNEL,
    status: "published",
    options: [{ id: "attend", label: "Attend", capacity: null }],
    reminderMinutes: [15],
    createThread: false,
    ...overrides,
  });
}

function createStoreHarness(input: EventInput = makeDungeon(), creatorId = ORGANIZER, id = EVENT_ID) {
  const db = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(db));
  const created = store.create(id, input, creatorId, NOW);

  assert.ok("event" in created, "synthetic event must be created");

  return { db, store, initial: created.event };
}

function makeStub(store: EventStore, overrides: Partial<EventObjectStub> = {}) {
  const edits: { readonly input: EventInput; readonly version: number; readonly now: string; readonly options?: EventEditCallOptions | undefined }[] = [];
  const unused = async (): Promise<never> => { throw new Error("unexpected stub method"); };

  const stub: EventObjectStub = {
    create: unused,
    signup: unused,
    transition: async (status, at) => store.transition(status, at),
    wake: unused,
    read: async () => store.read(),
    peekEditOperation: async (eventId, operation) => store.peekEditOperation(operation, eventId),
    edit: async (input, version, at, options) => {
      edits.push({ input, version, now: at, options });

      return store.edit(input, version, at, options === undefined ? undefined : { editOperation: options.operation });
    },
    ...overrides,
  };

  const namespace: EventNamespace = { getByName: () => stub };

  return { stub, namespace, edits };
}

interface DiscordOptions {
  readonly permissions?: string;
  readonly members?: ReadonlySet<string>;
  readonly includeRequiredRole?: boolean;
  readonly failChannels?: Error;
  readonly failRolesOnCall?: { readonly after: number; readonly error: Error };
  readonly membershipStatus?: number;
}

function makeDiscord(options: DiscordOptions = {}): typeof fetch {
  let roleCalls = 0;
  const members = options.members ?? new Set([ORGANIZER, OTHER, OFFICER, BOT]);

  return async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");

    if (path === `/guilds/${GUILD}/roles`) {
      roleCalls += 1;

      if (options.failRolesOnCall !== undefined && roleCalls > options.failRolesOnCall.after) {
        throw options.failRolesOnCall.error;
      }

      const roles = [
        { id: GUILD, name: "@everyone", permissions: options.permissions ?? ALL_PERMS, position: 0, managed: false },
        { id: OFFICER_ROLE, name: "Officer", permissions: "0", position: 2, managed: false },
      ];

      if (options.includeRequiredRole === true) {
        roles.push({ id: REQUIRED_ROLE, name: "Raider", permissions: "0", position: 1, managed: false });
      }

      return Response.json(roles);
    }

    if (path === `/guilds/${GUILD}/channels`) {
      if (options.failChannels !== undefined) throw options.failChannels;

      return Response.json([
        { id: LFG, guild_id: GUILD, name: "lfg", type: 0, permission_overwrites: [] },
        { id: RAID_CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] },
        { id: EVENTS_CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] },
      ]);
    }

    if (path === `/guilds/${GUILD}`) {
      return Response.json({ owner_id: OWNER });
    }

    if (path === "/users/@me") {
      return Response.json({ id: BOT });
    }

    const memberId = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`, "u").exec(path)?.[1];

    if (memberId !== undefined) {
      if (memberId !== BOT && options.membershipStatus !== undefined) {
        return new Response("error", { status: options.membershipStatus });
      }

      if (!members.has(memberId)) {
        return new Response("not found", { status: 404 });
      }

      return Response.json({ user: { id: memberId }, roles: memberId === OFFICER ? [OFFICER_ROLE] : [] });
    }

    throw new Error(`Unexpected Discord path ${path}`);
  };
}

interface PureServiceOptions {
  readonly source?: EventRescheduleSource;
  readonly operation?: EventRescheduleOperation;
  readonly now?: string;
  readonly event?: EventRescheduleSnapshot;
  readonly actor?: EventActor;
  readonly authorize?: (request: EventRescheduleAccessRequest) => Effect.Effect<AuthorizedEventReschedule, EventRescheduleDenied | EventRescheduleEvidenceUnavailable>;
  readonly peekOperation?: (request: EventReschedulePeekRequest) => Effect.Effect<EventRescheduleOwnerResult | null, EventRescheduleEvidenceUnavailable>;
  readonly prepare?: (request: EventReschedulePrepareRequest) => Effect.Effect<PreparedEventReschedule>;
  readonly checkSettings?: (request: EventRescheduleSettingsRequest) => Effect.Effect<void, EventRescheduleDenied | EventRescheduleEvidenceUnavailable>;
  readonly edit?: (request: EventRescheduleEditRequest) => Effect.Effect<EventRescheduleOwnerResult, EventRescheduleCommitUnknown>;
}

function buildPureServices(options: PureServiceOptions = {}) {
  const calls: string[] = [];
  const actor = options.actor ?? actorOf(ORGANIZER);

  const event: EventRescheduleSnapshot = options.event ?? {
    id: EVENT_ID,
    version: 3,
    status: "published",
    startsAt: "2026-11-09T01:00:00.000Z",
    endsAt: "2026-11-09T02:00:00.000Z",
    timeZone: "America/Chicago",
    cardPosted: false,
  };

  const services = Context.make(EventRescheduleRequest, { source: options.source ?? "chat", operation: options.operation }).pipe(
    Context.add(RequestTime, { now: options.now ?? NOW }),
    Context.add(EventRescheduleAccess, {
      authorize: request => Effect.suspend(() => {
        calls.push("authorize");

        return options.authorize ? options.authorize(request) : Effect.succeed({ actor, event });
      }),
      checkSettings: request => Effect.suspend(() => {
        calls.push("checkSettings");

        return options.checkSettings ? options.checkSettings(request) : Effect.void;
      }),
    }),
    Context.add(EventRescheduleOwner, {
      peekOperation: options.peekOperation === undefined
        ? undefined
        : request => Effect.suspend(() => {
          calls.push("peekOperation");

          return options.peekOperation ? options.peekOperation(request) : Effect.succeed(null);
        }),
      prepare: request => Effect.suspend(() => {
        calls.push("prepare");

        return options.prepare ? options.prepare(request) : Effect.succeed({ publishAt: null, valid: true });
      }),
      edit: request => Effect.suspend((): Effect.Effect<EventRescheduleOwnerResult, EventRescheduleCommitUnknown> => {
        calls.push("edit");

        return options.edit
          ? options.edit(request)
          : Effect.succeed({ event: { ...event, version: event.version + 1, startsAt: request.startsAt, endsAt: request.endsAt } });
      }),
    }),
  );

  return { services, calls };
}

test("event-reschedule capability stays isolated, aligns with domain types", async () => {
  const source = readFileSync(new URL("../src/capabilities/event-reschedule.ts", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(match => match[1] ?? "");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("../"), `unexpected parent import: ${specifier}`);
    assert.ok(!specifier.startsWith("node:"), `unexpected node builtin import: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:"), `unexpected cloudflare import: ${specifier}`);
    assert.ok(!specifier.startsWith("@sentry/"), `unexpected sentry import: ${specifier}`);
  }

  assert.deepEqual(EVENT_RESCHEDULE_SOURCES, ["chat", "addon"]);
  assert.equal(eventRescheduleContract.name, "event_reschedule");
  assert.deepEqual(eventRescheduleContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  assert.equal(Schema.decodeUnknownSync(RescheduleInput, strictFields)({ eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" }).version, 1);

  const tools = (effectTools({ prepare: () => { throw new Error("unused"); }, batch: () => { throw new Error("unused"); } }, eventTools({ FORM_SECRET: SECRET, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: GUILD }, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), { requester: ORGANIZER, now: NOW, requestId: "hash-check" })));

  const tool = tools.find(item => item.definition.function.name === "reschedule_run");
  assert.ok(tool);
});

test("eventReschedule rejects invalid input, DST gap and fold, invalid calendar dates, cancelled, started, and past targets", async () => {
  const valid = { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" };

  for (const bad of [
    null,
    { ...valid, extra: true },
    { ...valid, eventId: "not-hex" },
    { ...valid, version: 0 },
    { ...valid, version: 1.5 },
    { ...valid, date: "2026/11/08" },
    { ...valid, time: "7:30" },
    { ...valid, timeZone: "" },
    { ...valid, timeZone: "x".repeat(65) },
    { ...valid, durationMinutes: 14 },
    { ...valid, durationMinutes: 1_441 },
  ]) {
    const { services, calls } = buildPureServices();
    const outcome = await run(eventReschedule, bad, services);

    assert.ok(Result.isFailure(outcome) && outcome.failure instanceof InvalidInput, JSON.stringify(bad));
    assert.deepEqual(calls, []);
  }

  const cancelled = buildPureServices({ event: { id: EVENT_ID, version: 3, status: "cancelled", startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T02:00:00.000Z", timeZone: "America/Chicago" } });
  const cancelledResult = await run(eventReschedule, valid, cancelled.services);

  assert.ok(Result.isFailure(cancelledResult) && !(cancelledResult.failure instanceof InvalidInput));
  assert.deepEqual(cancelledResult.failure, { outcome: "refused", eventId: EVENT_ID, source: "chat", reason: "conflict", status: 409, message: "This run is cancelled. Post a new one instead." });
  assert.deepEqual(cancelled.calls, ["authorize"]);

  const started = buildPureServices({ event: { id: EVENT_ID, version: 3, status: "published", startsAt: NOW, endsAt: "2026-11-08T19:00:00.000Z", timeZone: "America/Chicago" } });
  const startedResult = await run(eventReschedule, valid, started.services);

  assert.ok(Result.isFailure(startedResult) && !(startedResult.failure instanceof InvalidInput));
  assert.equal(startedResult.failure.outcome, "refused");
  assert.equal(startedResult.failure.status, 409);
  assert.deepEqual(started.calls, ["authorize"]);

  const clockCases = [
    { now: "2026-03-01T12:00:00.000Z", date: "2026-03-08", time: "02:30" },
    { now: "2026-10-25T12:00:00.000Z", date: "2026-11-01", time: "01:30" },
    { now: "2026-02-01T12:00:00.000Z", date: "2026-02-30", time: "19:00" },
    { now: NOW, date: "2026-11-08", time: "25:00" },
    { now: NOW, date: "2026-11-08", time: "19:30", timeZone: "Mars/Olympus" },
  ] as const;

  for (const entry of clockCases) {
    const ctx = buildPureServices({ now: entry.now });

    const payload = "timeZone" in entry
      ? { eventId: EVENT_ID, version: 3, date: entry.date, time: entry.time, timeZone: entry.timeZone }
      : { eventId: EVENT_ID, version: 3, date: entry.date, time: entry.time };

    const outcome = await run(eventReschedule, payload, ctx.services);

    assert.ok(Result.isFailure(outcome) && !(outcome.failure instanceof InvalidInput));
    assert.equal(outcome.failure.outcome, "refused");
    assert.equal(outcome.failure.status, 400);
    assert.match(outcome.failure.message, /clock-change day/u);
    assert.deepEqual(ctx.calls, ["authorize"]);
  }

  const atNow = buildPureServices();
  const atNowResult = await run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "12:00" }, atNow.services);

  assert.ok(Result.isFailure(atNowResult) && !(atNowResult.failure instanceof InvalidInput));
  assert.deepEqual(atNowResult.failure, { outcome: "refused", eventId: EVENT_ID, source: "chat", reason: "invalid", status: 400, message: "Choose a future start time." });
  assert.deepEqual(atNow.calls, ["authorize"]);
});

test("eventReschedule returns unchanged for same-target repeats without checking settings or writing, and separates refusal, unavailable_evidence, and unknown_commit", async () => {
  const sameTarget = buildPureServices({
    source: "addon",
    event: { id: EVENT_ID, version: 4, status: "published", startsAt: "2026-11-09T01:30:00.000Z", endsAt: "2026-11-09T02:30:00.000Z", timeZone: "America/Chicago" },
  });

  const unchanged = await run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, sameTarget.services);

  assert.ok(Result.isSuccess(unchanged));
  assert.deepEqual(unchanged.success, {
    outcome: "unchanged",
    eventId: EVENT_ID,
    source: "addon",
    version: 4,
    startsAt: "2026-11-09T01:30:00.000Z",
    endsAt: "2026-11-09T02:30:00.000Z",
    timeZone: "America/Chicago",
  });
  assert.deepEqual(sameTarget.calls, ["authorize", "prepare"]);

  const unavailable = buildPureServices({
    authorize: () => Effect.fail(new EventRescheduleEvidenceUnavailable({ reason: "access", message: "Event access could not be checked. Try again." })),
  });

  const unavailableResult = await run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, unavailable.services);

  assert.ok(Result.isFailure(unavailableResult) && !(unavailableResult.failure instanceof InvalidInput));
  assert.equal(unavailableResult.failure.outcome, "unavailable_evidence");
  assert.deepEqual(unavailable.calls, ["authorize"]);

  const unknown = buildPureServices({
    edit: () => Effect.fail(new EventRescheduleCommitUnknown({ message: "The reschedule could not be confirmed." })),
  });

  const unknownResult = await run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, unknown.services);

  assert.ok(Result.isFailure(unknownResult) && !(unknownResult.failure instanceof InvalidInput));
  assert.equal(unknownResult.failure.outcome, "unknown_commit");
  assert.deepEqual(unknown.calls, ["authorize", "prepare", "checkSettings", "edit"]);

  for (const [status, message, reason] of [
    [409, "This event changed. Reload it before saving.", "stale"],
    [409, "The event card is being posted. Try again in a moment.", "conflict"],
    [410, "This run was deleted or is being deleted.", "gone"],
  ] as const) {
    const ownerRefused = buildPureServices({
      edit: () => Effect.succeed({ error: message, status }),
    });

    const projected = await projection(eventReschedule)({ eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, ownerRefused.services);

    assert.ok(Result.isSuccess(projected));
    assert.deepEqual(projected.success.json, { outcome: "refused", eventId: EVENT_ID, source: "chat", reason, status, message });
  }

  await assert.rejects(
    run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, buildPureServices({ actor: actorOf("   ") }).services),
    /empty memberId/u,
  );
  await assert.rejects(
    run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, buildPureServices({ event: { id: "0000000000000000", version: 3, status: "published", startsAt: "2026-11-09T01:00:00.000Z", endsAt: "2026-11-09T02:00:00.000Z", timeZone: "America/Chicago" } }).services),
    /different event/u,
  );
  await assert.rejects(
    run(eventReschedule, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" }, buildPureServices({ now: "not-a-date" }).services),
    /valid ISO instant/u,
  );
});

test("runEventReschedule preserves post-time rules, signup deadline fit, settings checks, failure separation, and LeaseLost propagation", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  const makeEnv = (namespace?: EventNamespace, secret?: string): WithDb<EventRescheduleEnv> => ({
    DB: f.d1,
    FORM_SECRET: secret,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    EVENT_OBJECT: namespace,
  });

  const reschedule = (
    env: WithDb<EventRescheduleEnv>,
    request: Omit<Parameters<typeof runEventReschedule>[2], "eventId" | "source" | "now">,
    discord?: DiscordOptions,
  ) => runEffect(env, runEventReschedule(env, withDiscordGlobalLimit(makeDiscord(discord), createDiscordGlobalLimit()), {
    ...request, eventId: EVENT_ID, source: "chat", now: NOW,
  }));

  const organizer = { memberId: ORGANIZER, version: 1, date: "2026-11-08", time: "19:30" };
  const officer = { memberId: OFFICER, verifiedMember: actorOf(OFFICER, true) };

  const raidHarness = createStoreHarness(makeRaid(), OFFICER);

  t.after(() => raidHarness.db.close());
  const raidStub = makeStub(raidHarness.store);

  const movedRaid = await reschedule(makeEnv(raidStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-16", time: "21:00" });

  assert.equal(movedRaid.kind, "applied");
  assert.equal(movedRaid.event.startsAt, "2026-11-17T03:00:00.000Z");
  assert.equal(movedRaid.event.publishAt, "2026-11-15T03:00:00.000Z");

  raidHarness.store.setPostRef(`event:${EVENT_ID}:card-posted`, "1");

  const movedPostedRaid = await reschedule(makeEnv(raidStub.namespace, SECRET), { ...officer, version: 2, date: "2026-11-17", time: "21:00" });

  assert.equal(movedPostedRaid.kind, "applied");
  assert.equal(movedPostedRaid.event.publishAt, "2026-11-15T03:00:00.000Z");

  const optionalHarness = createStoreHarness(makeRaid({ optional: true, publishAt: "2026-11-12T18:00:00.000Z" }), OFFICER);

  t.after(() => optionalHarness.db.close());
  const optionalStub = makeStub(optionalHarness.store);

  const beforePost = await reschedule(makeEnv(optionalStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-12", time: "12:00" });

  assert.equal(beforePost.kind, "refused");
  assert.equal(beforePost.decision.status, 400);
  assert.equal(beforePost.decision.message, "The new start must be after the post time. Change the post time first or post the card now.");
  assert.equal(optionalStub.edits.length, 0);

  const generalHarness = createStoreHarness(makeGeneral({ signupClosesAt: "2026-11-12T01:30:00.000Z", requiredRoleIds: [REQUIRED_ROLE] }), OFFICER);

  t.after(() => generalHarness.db.close());
  const generalStub = makeStub(generalHarness.store);

  const badDeadline = await reschedule(makeEnv(generalStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-10", time: "19:00" }, { includeRequiredRole: true });

  assert.equal(badDeadline.kind, "refused");
  assert.equal(badDeadline.decision.status, 400);
  assert.equal(badDeadline.decision.message, "These dates do not fit the event's other settings (post time or signup deadline). Change it on the events page.");
  assert.equal(generalStub.edits.length, 0);

  const missingRole = await reschedule(makeEnv(generalStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-12", time: "20:00" }, { includeRequiredRole: false });

  assert.equal(missingRole.kind, "refused");
  assert.equal(missingRole.decision.status, 400);
  assert.equal(missingRole.decision.message, "A required Discord role no longer exists.");
  assert.equal(generalStub.edits.length, 0);

  const settingsError = new Error("roles outage");

  const settingsOutage = await reschedule(makeEnv(generalStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-12", time: "20:00" }, { failRolesOnCall: { after: 2, error: settingsError } });

  assert.equal(settingsOutage.kind, "unavailable_evidence");
  assert.equal(settingsOutage.cause, settingsError);
  assert.equal(settingsOutage.decision.message, "Event settings could not be checked. Try again.");
  assert.equal(generalStub.edits.length, 0);

  const dungeonHarness = createStoreHarness(makeDungeon());

  t.after(() => dungeonHarness.db.close());
  const dungeonStub = makeStub(dungeonHarness.store);

  assert.equal((await reschedule(makeEnv(dungeonStub.namespace, ""), organizer)).kind, "unavailable_evidence");
  assert.equal((await reschedule(makeEnv(undefined, SECRET), organizer)).kind, "unavailable_evidence");

  const notMember = await reschedule(makeEnv(dungeonStub.namespace, SECRET), organizer, { members: new Set([BOT]) });

  assert.equal(notMember.kind, "refused");
  assert.equal(notMember.decision.status, 403);

  const memberOutage = await reschedule(makeEnv(dungeonStub.namespace, SECRET), organizer, { membershipStatus: 503 });

  assert.equal(memberOutage.kind, "unavailable_evidence");

  const noThreads = await reschedule(makeEnv(dungeonStub.namespace, SECRET), { ...organizer, verifiedMember: actorOf(ORGANIZER) }, { permissions: NO_THREAD_PERMS });

  assert.equal(noThreads.kind, "refused");
  assert.equal(noThreads.decision.status, 403);
  assert.equal(noThreads.decision.message, "The bot needs permission to create and manage event threads.");

  const channelError = new Error("channels outage");

  const accessOutage = await reschedule(makeEnv(dungeonStub.namespace, SECRET), { ...organizer, verifiedMember: actorOf(ORGANIZER) }, { failChannels: channelError });

  assert.equal(accessOutage.kind, "unavailable_evidence");
  assert.equal(accessOutage.cause, channelError);
  assert.equal(accessOutage.decision.message, "Event access could not be checked. Try again.");

  const lease = new LeaseLost("run closed");

  await assert.rejects(
    reschedule(makeEnv(makeStub(dungeonHarness.store, { read: async () => { throw lease; } }).namespace, SECRET), { ...organizer, verifiedMember: actorOf(ORGANIZER) }),
    error => error === lease,
  );
  await assert.rejects(
    reschedule(makeEnv(dungeonStub.namespace, SECRET), { ...organizer, verifiedMember: actorOf(ORGANIZER) }, { failChannels: lease }),
    error => error === lease,
  );
  await assert.rejects(
    reschedule(makeEnv(makeStub(dungeonHarness.store, { edit: async () => { throw lease; } }).namespace, SECRET), { ...organizer, verifiedMember: actorOf(ORGANIZER) }),
    error => error === lease,
  );
  await assert.rejects(
    reschedule(makeEnv(generalStub.namespace, SECRET), { ...officer, version: 1, date: "2026-11-12", time: "20:00" }, { failRolesOnCall: { after: 2, error: lease } }),
    error => error === lease,
  );
  await assert.rejects(
    reschedule(makeEnv(dungeonStub.namespace, SECRET), { ...organizer, verifiedMember: actorOf(OTHER) }),
    /does not match memberId/u,
  );
});

test("chat and installer enforce identical rules, preserve wire replies, and handle unavailable evidence versus lost-reply unknown commit", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'member', '[]', ?)").run(ORGANIZER, NOW);
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other', 'member', '[]', ?)").run(OTHER, NOW);
  f.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER, NOW);

  const organizerKey = (await f.memberInstall(ORGANIZER)).update_key;
  const otherKey = (await f.memberInstall(OTHER)).update_key;

  const harness = createStoreHarness(makeDungeon());

  t.after(() => harness.db.close());
  let dropAfterEdit: Error | null = null;
  let readFailure: Error | null = null;

  const stub = makeStub(harness.store, {
    read: async () => {
      if (readFailure !== null) throw readFailure;

      return harness.store.read();
    },
    edit: async (input, version, at, options) => {
      stub.edits.push({ input, version, now: at, options });
      const result = harness.store.edit(input, version, at, options === undefined ? undefined : { editOperation: options.operation });

      if (dropAfterEdit !== null) {
        const err = dropAfterEdit;
        dropAfterEdit = null;
        throw err;
      }

      return result;
    },
  });

  const env = {
    DB: f.d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    EVENT_OBJECT: stub.namespace,
  };

  let ipCounter = 10;

  const nextIp = () => `203.0.113.${++ipCounter}`;

  interface AddonRescheduleBody {
    readonly op: "reschedule";
    readonly command_id: string;
    readonly event_id: string;
    readonly version: number;
    readonly date: string;
    readonly time: string;
  }

  const callChat = async (who: string, args: RescheduleInput, discord: typeof fetch = makeDiscord()) => {
    const tool = (effectTools(env, eventTools(env, withDiscordGlobalLimit(discord, createDiscordGlobalLimit()), { requester: who, now: NOW, requestId: "req-1" }))).find(item => item.definition.function.name === "reschedule_run");

    return await (runOptional(tool?.run(JSON.stringify(args), { id: "call-1" })) ?? Promise.reject(new Error("missing reschedule_run")));
  };

  const callAddon = (key: string, body: AddonRescheduleBody, discord: typeof fetch = makeDiscord()) => runEffect(env, handleCalendarRequest(
    new Request("https://tigerteam.gg/api/addon/calendar/action", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "CF-Connecting-IP": nextIp() },
      body: JSON.stringify(body),
    }),
    env,
    NOW,
    withDiscordGlobalLimit(discord, createDiscordGlobalLimit()),
  ));

  const chatDenied = await callChat(OTHER, { eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" });
  const addonDenied = await callAddon(otherKey, { op: "reschedule", command_id: "cmd-deny-1", event_id: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" });

  assert.equal(chatDenied, '{"error":"Only the run organizer or a current officer can change this run. Nothing was changed."}');
  assert.equal(addonDenied.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(addonReplySchema)(await addonDenied.json()), {
    outcome: "refused", reason: "not_allowed", message: "Only the run organizer or a current officer can change this run.", event_id: EVENT_ID, result: "",
  });

  readFailure = new Error("read timeout");
  assert.equal(
    await callChat(ORGANIZER, { eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" }),
    '{"error":"The event could not be read. Try again. Nothing was changed."}',
  );
  const addonReadFail = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-read-1", event_id: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" });

  assert.equal(addonReadFail.status, 503);
  assert.equal(countRows(f.database, "SELECT COUNT(*) AS total FROM addon_calendar_commands WHERE command_id = ?", "cmd-read-1"), 0);
  readFailure = null;
  assert.equal(stub.edits.length, 0);

  const editTimeout = new Error("owner edit timeout");
  dropAfterEdit = editTimeout;
  await assert.rejects(
    callChat(ORGANIZER, { eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" }),
    error => error === editTimeout,
  );
  assert.equal(harness.store.read()?.version, 2);
  assert.equal(stub.edits.length, 1);

  const chatRetry = await callChat(ORGANIZER, { eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" });

  assert.equal(
    chatRetry,
    '{"outcome":"rescheduled","run":{"eventId":"abcdef0123456789","version":2,"kind":"dungeon","title":"Deadmines","status":"published","startsAt":"2026-11-09T01:30:00.000Z","endsAt":"2026-11-09T02:30:00.000Z","timeZone":"America/Chicago","organizerTime":"Sun, Nov 8, 7:30 PM CST","discordStart":"<t:1794187800:F>","discordEnd":"<t:1794191400:t>","organizer":"you","canReschedule":true,"canCancel":true,"canDelete":false,"canPublish":false,"signupsOpen":true,"held":false,"postsAt":null,"yourSignup":null,"repeatsWeekly":false,"official":null,"optional":null,"groupLimit":5,"roles":[{"label":"Tank","capacity":1},{"label":"Healer","capacity":1},{"label":"DPS","capacity":3}],"notes":"","confirmed":0,"waiting":0}}',
  );

  const addonRetry = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-same-1", event_id: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30" });

  assert.equal(addonRetry.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(addonReplySchema)(await addonRetry.json()), {
    outcome: "applied", reason: "", message: "The new time is saved.", event_id: EVENT_ID, result: "moved",
  });
  assert.equal(stub.edits.length, 1);

  dropAfterEdit = new Error("addon edit timeout");
  const addonLost = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-lost-1", event_id: EVENT_ID, version: 2, date: "2026-11-08", time: "20:00" });

  assert.equal(addonLost.status, 503);
  assert.equal(countRows(f.database, "SELECT COUNT(*) AS total FROM addon_calendar_commands WHERE command_id = ? AND outcome = 'pending'", "cmd-lost-1"), 1);
  assert.equal(stub.edits.length, 2);

  const addonRecovered = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-lost-1", event_id: EVENT_ID, version: 2, date: "2026-11-08", time: "20:00" });

  assert.equal(addonRecovered.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(addonReplySchema)(await addonRecovered.json()), {
    outcome: "applied", reason: "", message: "The new time is saved.", event_id: EVENT_ID, result: "moved",
  });
  assert.equal(stub.edits.length, 2);

  assert.equal(
    await callChat(ORGANIZER, { eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "21:00" }),
    '{"error":"The run changed after your read. Read guild_runs again and check before one more try. Nothing was changed."}',
  );
  const addonStale = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-stale-1", event_id: EVENT_ID, version: 1, date: "2026-11-08", time: "21:00" });

  assert.equal(addonStale.status, 200);
  assert.deepEqual(Schema.decodeUnknownSync(addonReplySchema)(await addonStale.json()), {
    outcome: "refused", reason: "stale", message: "This event changed. Reload it before saving.", event_id: EVENT_ID, result: "",
  });

  const revoked = makeDiscord({ members: new Set([BOT]) });

  assert.equal(await callChat(ORGANIZER, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "20:00" }, revoked), '{"error":"This app is for current Tiger Team members. Nothing was changed."}');
  assert.equal((await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-revoked-1", event_id: EVENT_ID, version: 3, date: "2026-11-08", time: "20:00" }, revoked)).status, 401);

  const channelOutage = makeDiscord({ failChannels: new Error("discord down") });

  assert.equal(await callChat(ORGANIZER, { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "21:30" }, channelOutage), '{"error":"Event access could not be checked. Try again. Nothing was changed."}');
  assert.equal((await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-chan-1", event_id: EVENT_ID, version: 3, date: "2026-11-08", time: "21:30" }, channelOutage)).status, 503);
  assert.equal(countRows(f.database, "SELECT COUNT(*) AS total FROM addon_calendar_commands WHERE command_id = ?", "cmd-chan-1"), 0);

  const chatGap = await callChat(ORGANIZER, { eventId: EVENT_ID, version: 3, date: "2027-03-14", time: "02:30" });
  const addonGap = await callAddon(organizerKey, { op: "reschedule", command_id: "cmd-gap-1", event_id: EVENT_ID, version: 3, date: "2027-03-14", time: "02:30" });

  assert.match(chatGap, /clock-change day.*Nothing was changed\./u);
  assert.equal(addonGap.status, 200);
  assert.equal(Schema.decodeUnknownSync(addonReplySchema)(await addonGap.json()).reason, "invalid");
});

test("rescheduling through the real EventObject posts one move notice for confirmed attendees and never repeats on retry", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());
  const eventDb = new DatabaseSync(":memory:");

  t.after(() => eventDb.close());
  const sql = sqliteEventSql(eventDb);
  const store = new EventStore(sql);
  const notices: { readonly content: string; readonly users: readonly string[] }[] = [];
  let messageSeq = 0;

  t.mock.method(Date, "now", () => Date.parse(NOW));
  const bodySchema = Schema.Struct({ content: Schema.String, allowed_mentions: Schema.Struct({ users: Schema.Array(Schema.String) }) });

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace("/api/v10", "");
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");

    if (method === "GET" && path.endsWith("/messages")) return Response.json([]);

    if (method === "GET" && path.startsWith(`/channels/${LFG}/messages/`)) {
      return Response.json({ id: path.split("/").at(-1) });
    }

    if ((method === "GET" || method === "PATCH") && path === "/channels/700000000000000001") {
      return Response.json({ id: "700000000000000001", guild_id: GUILD, name: "Deadmines", type: 11, thread_metadata: { archived: false, locked: false } });
    }

    if (method === "POST" && path === `/channels/${LFG}/messages`) {
      messageSeq += 1;

      return Response.json({ id: `60000000000000000${messageSeq}` });
    }

    if (method === "PATCH" && path.startsWith(`/channels/${LFG}/messages/`)) {
      return Response.json({ id: path.split("/").at(-1) });
    }

    if (method === "POST" && path.endsWith("/threads")) {
      return Response.json({ id: "700000000000000001" });
    }

    if (method === "PUT" && path.includes("/thread-members/")) {
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path === "/channels/700000000000000001/messages") {
      const text = init?.body === undefined ? "" : String(init.body);
      const parsed = Schema.decodeUnknownSync(bodySchema)(JSON.parse(text));
      notices.push({ content: parsed.content, users: parsed.allowed_mentions.users });
      messageSeq += 1;

      return Response.json({ id: `60000000000000000${messageSeq}` });
    }

    return makeDiscord()(input, init);
  };

  t.mock.method(globalThis, "fetch", transport);

  const EventObject = await loadEventObject(t);
  const object = createEventObject(EventObject, f.d1, sql);

  const created = await object.create(EVENT_ID, makeDungeon(), ORGANIZER, NOW);

  assert.ok("event" in created);
  assert.ok("event" in await object.signup(ORGANIZER, "Tank One", "tank", NOW, []));
  assert.ok("event" in await object.signup(OTHER, "Tank Two", "tank", NOW, []));
  await object.wake();
  assert.equal(notices.length, 0);

  const beforeVersion = store.read()?.version ?? 0;

  const stub: EventObjectStub = {
    create: (...args) => object.create(...args),
    read: () => object.read(),
    peekEditOperation: (...args) => object.peekEditOperation(...args),
    edit: (...args) => object.edit(...args),
    signup: (...args) => object.signup(...args),
    transition: (...args) => object.transition(...args),
    wake: () => object.wake(),
  };

  const env: WithDb<EventRescheduleEnv> = {
    DB: f.d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    EVENT_OBJECT: { getByName: () => stub },
  };

  const first = await runEffect(env, runEventReschedule(env, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), {
    memberId: ORGANIZER, verifiedMember: actorOf(ORGANIZER), eventId: EVENT_ID, version: beforeVersion, date: "2026-11-08", time: "19:30", source: "chat", now: NOW,
  }));

  assert.equal(first.kind, "applied");
  assert.equal(first.decision.outcome, "rescheduled");
  await object.wake();

  const retry = await runEffect(env, runEventReschedule(env, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), {
    memberId: ORGANIZER, verifiedMember: actorOf(ORGANIZER), eventId: EVENT_ID, version: beforeVersion, date: "2026-11-08", time: "19:30", source: "addon", now: NOW,
  }));

  assert.equal(retry.kind, "applied");
  assert.equal(retry.decision.outcome, "unchanged");
  await object.wake();

  assert.equal(store.read()?.version, beforeVersion + 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0]?.content ?? "", /^<@400000000000000001> Heads up: this run moved to /u);
  assert.deepEqual(notices[0]?.users, [ORGANIZER], "only confirmed attendees are mentioned");
});

test("eventReschedule validates trusted operations, checks peek after authorize before time checks, and handles write-time replays and conflicts", async t => {
  const valid = { eventId: EVENT_ID, version: 3, date: "2026-11-08", time: "19:30" };
  const operation = { id: "addon:cmd-op-1", digest: "a".repeat(64) };

  const receipt: EditReceipt = {
    outcome: "applied",
    eventId: EVENT_ID,
    eventVersion: 4,
    startsAt: "2026-11-09T01:30:00.000Z",
    endsAt: "2026-11-09T02:30:00.000Z",
    timeZone: "America/Chicago",
  };

  const latest: EventRescheduleSnapshot = {
    id: EVENT_ID,
    version: 5,
    status: "cancelled",
    startsAt: "2026-11-09T04:00:00.000Z",
    endsAt: "2026-11-09T05:00:00.000Z",
    timeZone: "America/Chicago",
  };

  for (const badOperation of [
    { id: "", digest: "a".repeat(64) },
    { id: " addon:cmd-1", digest: "a".repeat(64) },
    { id: "addon:", digest: "a".repeat(64) },
    { id: "chat:cmd-1", digest: "a".repeat(64) },
    { id: "addon:cmd-1", digest: "" },
    { id: "addon:cmd-1", digest: " abc" },
  ]) {
    const ctx = buildPureServices({ source: "addon", operation: badOperation });

    await assert.rejects(run(eventReschedule, valid, ctx.services), /operation identity is invalid/u);
    assert.deepEqual(ctx.calls, []);
  }

  const denied = buildPureServices({
    source: "addon",
    operation,
    authorize: () => Effect.fail(new EventRescheduleDenied({ status: 403, reason: "not_allowed", message: "denied" })),
    peekOperation: () => Effect.succeed({ event: latest, receipt, replayed: true }),
  });

  const deniedOutcome = await run(eventReschedule, valid, denied.services);

  assert.ok(Result.isFailure(deniedOutcome) && !(deniedOutcome.failure instanceof InvalidInput));
  assert.equal(deniedOutcome.failure.outcome, "refused");
  assert.deepEqual(denied.calls, ["authorize"]);

  const replayed = buildPureServices({
    source: "addon",
    operation,
    now: "2026-11-10T00:00:00.000Z",
    event: latest,
    peekOperation: () => Effect.succeed({ event: latest, receipt, replayed: true }),
  });

  const replayedOutcome = await run(eventReschedule, valid, replayed.services);

  assert.ok(Result.isSuccess(replayedOutcome));
  assert.deepEqual(replayedOutcome.success, {
    outcome: "rescheduled",
    eventId: EVENT_ID,
    source: "addon",
    version: 4,
    startsAt: receipt.startsAt,
    endsAt: receipt.endsAt,
    timeZone: receipt.timeZone,
  });
  assert.deepEqual(replayed.calls, ["authorize", "peekOperation"]);

  const peekUnavailable = buildPureServices({
    source: "addon",
    operation,
    peekOperation: () => Effect.fail(new EventRescheduleEvidenceUnavailable({ reason: "replay", message: "The reschedule could not be checked. Try again." })),
  });

  const peekUnavailableOutcome = await run(eventReschedule, valid, peekUnavailable.services);

  assert.ok(Result.isFailure(peekUnavailableOutcome) && !(peekUnavailableOutcome.failure instanceof InvalidInput));
  assert.equal(peekUnavailableOutcome.failure.outcome, "unavailable_evidence");
  assert.deepEqual(peekUnavailable.calls, ["authorize", "peekOperation"]);

  const peekConflict = buildPureServices({
    source: "addon",
    operation,
    peekOperation: () => Effect.succeed({ error: "This command id was used for another command.", status: 409, conflict: "key_conflict" }),
  });

  const peekConflictOutcome = await run(eventReschedule, valid, peekConflict.services);

  assert.ok(Result.isFailure(peekConflictOutcome) && !(peekConflictOutcome.failure instanceof InvalidInput));
  assert.deepEqual(peekConflictOutcome.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "addon",
    reason: "key_conflict",
    status: 409,
    message: "This command id was used for another command.",
  });

  const writeConflict = buildPureServices({
    source: "addon",
    operation,
    peekOperation: () => Effect.succeed(null),
    edit: () => Effect.succeed({ error: "This command id was used for another command.", status: 409, conflict: "key_conflict" }),
  });

  const writeConflictOutcome = await run(eventReschedule, valid, writeConflict.services);

  assert.ok(Result.isFailure(writeConflictOutcome) && !(writeConflictOutcome.failure instanceof InvalidInput));
  assert.equal(writeConflictOutcome.failure.outcome, "refused");
  assert.equal(writeConflictOutcome.failure.reason, "key_conflict");
  assert.deepEqual(writeConflict.calls, ["authorize", "peekOperation", "prepare", "checkSettings", "edit"]);

  await assert.rejects(
    run(eventReschedule, valid, buildPureServices({ source: "addon", operation, peekOperation: () => Effect.succeed({ event: latest }) }).services),
    /non-replayed decision/u,
  );
  await assert.rejects(
    run(eventReschedule, valid, buildPureServices({ source: "addon", operation, edit: () => Effect.succeed({ event: latest, replayed: true }) }).services),
    /replay without a receipt/u,
  );
  await assert.rejects(
    run(eventReschedule, valid, buildPureServices({
      source: "addon",
      operation,
      peekOperation: () => Effect.succeed({ event: latest, receipt: { ...receipt, eventId: "0000000000000000" }, replayed: true }),
    }).services),
    /receipt for a different event/u,
  );

  const f = await openFixture();

  t.after(() => f.database.close());
  const harness = createStoreHarness(makeDungeon());

  t.after(() => harness.db.close());

  const envBase: WithDb<EventRescheduleEnv> = {
    DB: f.d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
  };

  const peekErr = new Error("peek store error");
  const failingPeekStub = makeStub(harness.store, { peekEditOperation: async () => { throw peekErr; } });

  const peekFailed = await runEffect(envBase, runEventReschedule({ ...envBase, EVENT_OBJECT: failingPeekStub.namespace }, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), {
    memberId: ORGANIZER, verifiedMember: actorOf(ORGANIZER), eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30", source: "addon", now: NOW, operation,
  }));

  assert.equal(peekFailed.kind, "unavailable_evidence");
  assert.equal(peekFailed.cause, peekErr);
  assert.equal(failingPeekStub.edits.length, 0);

  const lease = new LeaseLost("lost lease during peek");

  await assert.rejects(
    runEffect(envBase, runEventReschedule({ ...envBase, EVENT_OBJECT: makeStub(harness.store, { peekEditOperation: async () => { throw lease; } }).namespace }, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), {
      memberId: ORGANIZER, verifiedMember: actorOf(ORGANIZER), eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30", source: "addon", now: NOW, operation,
    })),
    error => error === lease,
  );

  const raceStub = makeStub(harness.store, {
    peekEditOperation: async () => {
      const op1 = harness.store.edit({ ...makeDungeon(), startsAt: "2026-11-09T01:30:00.000Z", endsAt: "2026-11-09T02:30:00.000Z" }, 1, NOW, {
        editOperation: { memberId: ORGANIZER, ...operation },
      });

      assert.ok("event" in op1);

      const op2 = harness.store.edit({ ...makeDungeon(), startsAt: "2026-11-09T03:00:00.000Z", endsAt: "2026-11-09T04:00:00.000Z" }, 2, NOW, {
        editOperation: { memberId: OFFICER, id: "addon:cmd-op-2", digest: "b".repeat(64) },
      });

      assert.ok("event" in op2);

      return null;
    },
  });

  const raced = await runEffect(envBase, runEventReschedule({ ...envBase, EVENT_OBJECT: raceStub.namespace }, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), {
    memberId: ORGANIZER, verifiedMember: actorOf(ORGANIZER), eventId: EVENT_ID, version: 1, date: "2026-11-08", time: "19:30", source: "addon", now: NOW, operation,
  }));

  assert.equal(raced.kind, "applied");
  assert.equal(raced.decision.outcome, "rescheduled");
  assert.equal(raced.decision.version, 2);
  assert.equal(raced.decision.startsAt, "2026-11-09T01:30:00.000Z");
  assert.equal(raced.event.version, 3);
  assert.equal(raced.event.startsAt, "2026-11-09T03:00:00.000Z");
  assert.equal(harness.store.read()?.version, 3);
});

test("EventStore and EventObject preserve atomic rollback, pre-migration/rollback compatibility, cleared publish receipts, and skip stale projections on replay", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  const coldDb = new DatabaseSync(":memory:");

  t.after(() => coldDb.close());
  const coldSql = sqliteEventSql(coldDb);
  const op1 = { memberId: ORGANIZER, id: "addon:cmd-store-1", digest: "1".repeat(64) };

  assert.equal(peekEventEdit(coldSql, EVENT_ID, op1), null);
  assert.equal(countRows(coldDb, "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'"), 0);

  const legacyDb = new DatabaseSync(":memory:");

  t.after(() => legacyDb.close());
  legacyDb.exec("CREATE TABLE event_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot TEXT NOT NULL, delivered_version INTEGER NOT NULL DEFAULT 0, initial_input TEXT NOT NULL)");
  legacyDb.exec("CREATE TABLE event_posts (job_key TEXT PRIMARY KEY, result_ref TEXT NOT NULL)");
  const scheduled = makeRaid({ optional: true, publishAt: "2026-11-12T18:00:00.000Z" });
  const initialSnapshot = { ...scheduled, id: EVENT_ID, creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] };

  legacyDb.prepare("INSERT INTO event_state (id, snapshot, delivered_version, initial_input) VALUES (1, ?, 0, ?)").run(JSON.stringify(initialSnapshot), JSON.stringify(scheduled));
  const legacySql = sqliteEventSql(legacyDb);

  assert.equal(peekEventEdit(legacySql, EVENT_ID, op1), null);
  assert.equal(countRows(legacyDb, "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name = 'event_edit_receipts'"), 0);

  const store = new EventStore(legacySql);

  assert.equal(store.read()?.version, 1);
  assert.equal(store.read()?.publishAt, "2026-11-12T18:00:00.000Z");

  const clearedTime = "2026-11-08T18:05:00.000Z";
  const clearedInput = { ...scheduled, publishAt: clearedTime };
  const cleared = store.edit(clearedInput, 1, clearedTime, { clearedPublishAt: true });

  assert.ok("event" in cleared);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...scheduled, publishAt: null }, 1), true);

  const moved1Input = { ...clearedInput, startsAt: "2026-11-15T03:00:00.000Z", endsAt: "2026-11-15T05:00:00.000Z" };

  legacyDb.exec("CREATE TRIGGER abort_edit_receipt BEFORE INSERT ON event_edit_receipts BEGIN SELECT RAISE(ABORT, 'edit receipt write failed'); END;");
  assert.throws(
    () => store.edit(moved1Input, 2, clearedTime, { editOperation: op1 }),
    /edit receipt write failed/u,
  );
  const reopenedAfterAbort = new EventStore(legacySql);

  assert.equal(reopenedAfterAbort.read()?.version, 2);
  assert.equal(countRows(legacyDb, "SELECT COUNT(*) AS total FROM event_edit_receipts"), 0);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...scheduled, publishAt: null }, 1), true);
  legacyDb.exec("DROP TRIGGER abort_edit_receipt");

  legacyDb.exec("CREATE TRIGGER abort_clear_delete BEFORE DELETE ON event_posts WHEN OLD.job_key = 'cleared-publish-edit' BEGIN SELECT RAISE(ABORT, 'clear delete failed'); END;");
  assert.throws(
    () => reopenedAfterAbort.edit(moved1Input, 2, clearedTime, { editOperation: op1 }),
    /clear delete failed/u,
  );
  assert.equal(new EventStore(legacySql).read()?.version, 2);
  assert.equal(countRows(legacyDb, "SELECT COUNT(*) AS total FROM event_edit_receipts"), 0);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...scheduled, publishAt: null }, 1), true);
  legacyDb.exec("DROP TRIGGER abort_clear_delete");

  const moved1 = reopenedAfterAbort.edit(moved1Input, 2, clearedTime, { editOperation: op1 });

  assert.ok("event" in moved1 && moved1.replayed === false && moved1.receipt?.eventVersion === 3);
  const clear2Time = "2026-11-08T18:10:00.000Z";
  const clear2 = reopenedAfterAbort.edit({ ...moved1Input, publishAt: clear2Time }, 3, clear2Time, { clearedPublishAt: true });

  assert.ok("event" in clear2);
  const replayMoved1 = reopenedAfterAbort.edit(clearedInput, 2, clearedTime, { editOperation: op1 });

  assert.ok("event" in replayMoved1 && replayMoved1.replayed === true && replayMoved1.receipt?.eventVersion === 3 && replayMoved1.event.version === 4);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...moved1Input, publishAt: null }, 3), true);

  const opClear = { memberId: OFFICER, id: "addon:cmd-store-clear", digest: "9".repeat(64) };
  const clear3Time = "2026-11-08T18:15:00.000Z";
  const clear3Input = { ...moved1Input, publishAt: clear3Time, title: "Karazhan Clear" };
  const clear3 = reopenedAfterAbort.edit(clear3Input, 4, clear3Time, { clearedPublishAt: true, editOperation: opClear });

  assert.ok("event" in clear3 && clear3.replayed === false && clear3.event.version === 5);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...clear3Input, publishAt: null }, 4), true);
  const replayClear3 = reopenedAfterAbort.edit(clear3Input, 4, clear3Time, { editOperation: opClear });

  assert.ok("event" in replayClear3 && replayClear3.replayed === true && replayClear3.receipt?.eventVersion === 5);
  assert.equal(peekClearedPublishEdit(legacySql, EVENT_ID, { ...clear3Input, publishAt: null }, 4), true);

  const invalidOp = reopenedAfterAbort.edit(clearedInput, 5, clearedTime, { editOperation: { memberId: " ", id: "addon:x", digest: "1" } });

  assert.ok("error" in invalidOp && invalidOp.status === 400);
  assert.equal(peekEventEdit(legacySql, "0000000000000000", op1), null);
  legacyDb.prepare("UPDATE event_edit_receipts SET payload = ? WHERE member_id = ? AND operation_id = ?")
    .run(JSON.stringify({ eventId: "0000000000000000", startsAt: "2026-11-15T03:00:00.000Z", endsAt: "2026-11-15T05:00:00.000Z", timeZone: "America/Chicago" }), op1.memberId, op1.id);
  const wrongEvent = peekEventEdit(legacySql, EVENT_ID, op1);

  assert.ok(wrongEvent !== null && "error" in wrongEvent && wrongEvent.conflict === "key_conflict");

  const rolledBack = reopenedAfterAbort.edit({ ...clear3Input, title: "Karazhan Older Worker" }, 5, "2026-11-08T18:20:00.000Z");

  assert.ok("event" in rolledBack && rolledBack.event.version === 6);
  const rolledForward = new EventStore(legacySql).peekEditOperation(opClear, EVENT_ID);

  assert.ok(rolledForward !== null && "event" in rolledForward && rolledForward.replayed === true && rolledForward.receipt?.eventVersion === 5 && rolledForward.event.version === 6);

  legacyDb.exec("DELETE FROM event_state; DELETE FROM event_posts; DELETE FROM event_post_attempts; INSERT OR REPLACE INTO event_deletion (id, state) VALUES (1, 'complete');");
  assert.equal(countRows(legacyDb, "SELECT COUNT(*) AS total FROM event_edit_receipts"), 2);
  const deletedPeek = peekEventEdit(legacySql, EVENT_ID, op1);

  assert.ok(deletedPeek !== null && "error" in deletedPeek && deletedPeek.status === 410);
  new EventStore(legacySql);
  assert.equal(countRows(legacyDb, "SELECT COUNT(*) AS total FROM event_edit_receipts"), 0);

  const EventObject = await loadEventObject(t);

  const objDb = new DatabaseSync(":memory:");

  t.after(() => objDb.close());
  const objSql = sqliteEventSql(objDb);
  let indexWrites = 0;
  let failAlarm = false;

  t.mock.method(Date, "now", () => Date.parse(NOW));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected Discord call"); });
  let onRaidOptionalRead: (() => void) | null = null;

  const wrapStatement = (query: string, stmt: ReturnType<typeof f.d1.prepare>): ReturnType<typeof f.d1.prepare> => ({
    bind: (...values) => wrapStatement(query, stmt.bind(...values)),
    first: async <T extends object>() => {
      if (query.includes("SELECT is_optional FROM raids") && onRaidOptionalRead !== null) {
        const hook = onRaidOptionalRead;
        onRaidOptionalRead = null;
        hook();
      }

      return stmt.first<T>();
    },
    all: () => stmt.all(),
    run: async () => {
      if (query.includes("event_index")) indexWrites += 1;

      return stmt.run();
    },
  });

  const makeObject = () => createEventObject(
    EventObject,
    { prepare: query => wrapStatement(query, f.d1.prepare(query)) },
    objSql,
    {
      getAlarm: async () => 1,
      setAlarm: async () => {
        if (failAlarm) throw new Error("Stopped before setting the alarm");
      },
    },
  );

  assert.equal(await makeObject().peekEditOperation(EVENT_ID, op1), null);
  assert.equal(countRows(objDb, "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'"), 0);

  const object = makeObject();
  const baseRaid = makeRaid();

  assert.ok("event" in await object.create(EVENT_ID, baseRaid, OFFICER, NOW));
  const moveA = { ...baseRaid, startsAt: "2026-11-16T02:00:00.000Z", endsAt: "2026-11-16T04:00:00.000Z", publishAt: "2026-11-14T02:00:00.000Z" };
  const moveB = { ...baseRaid, startsAt: "2026-11-17T02:00:00.000Z", endsAt: "2026-11-17T04:00:00.000Z", publishAt: "2026-11-15T02:00:00.000Z" };

  failAlarm = true;
  await assert.rejects(object.edit(moveA, 1, NOW, { operation: op1 }), /Stopped before setting the alarm/u);
  failAlarm = false;
  objDb.prepare("INSERT INTO event_posts (job_key, result_ref) VALUES ('quiet-first-post', '1')").run();
  const beforePeek = countRows(objDb, "SELECT total_changes() AS total");
  const alarmWrite = async () => assert.fail("A cold receipt lookup must leave alarms unchanged.");
  const cold = createEventObject(EventObject, f.d1, objSql, { setAlarm: alarmWrite, deleteAlarm: alarmWrite });
  const quiet = await cold.peekEditOperation(EVENT_ID, op1);

  assert.ok(quiet !== null && "event" in quiet && quiet.receipt?.eventVersion === 2);
  assert.equal(quiet.event.organizerName, null);
  assert.equal(countRows(objDb, "SELECT total_changes() AS total"), beforePeek);
  objDb.prepare("DELETE FROM event_posts WHERE job_key = 'quiet-first-post'").run();
  const recovered = makeObject();
  const receiptA = await recovered.peekEditOperation(EVENT_ID, op1);

  assert.ok(receiptA !== null && "event" in receiptA && receiptA.receipt?.eventVersion === 2);
  const indexedVersion = () => f.database.prepare("SELECT indexed_version FROM event_index WHERE id = ?").get(EVENT_ID)?.["indexed_version"];

  assert.equal(indexedVersion(), 1);
  await recovered.wake();
  assert.equal(indexedVersion(), 2);
  assert.equal((await recovered.read())?.startsAt, moveA.startsAt);
  assert.ok("event" in await recovered.edit(moveB, 2, NOW, { operation: { memberId: OFFICER, id: "addon:cmd-store-1", digest: "2".repeat(64) } }));
  objDb.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${EVENT_ID}:card-posted`);

  const restarted = makeObject();
  const writesBeforeReplay = indexWrites;
  const peeked = await restarted.peekEditOperation(EVENT_ID, op1);

  assert.ok(peeked !== null && "event" in peeked && peeked.replayed === true && peeked.receipt?.eventVersion === 2 && peeked.event.version === 3);
  const directReplay = await restarted.edit(moveA, 1, NOW, { operation: op1 });

  assert.ok("event" in directReplay && directReplay.replayed === true && directReplay.receipt?.eventVersion === 2 && directReplay.event.version === 3);
  const directConflict = await restarted.edit(moveB, 1, NOW, { operation: { ...op1, digest: "3".repeat(64) } });

  assert.ok("error" in directConflict && directConflict.status === 409 && directConflict.conflict === "key_conflict");
  assert.equal(indexWrites, writesBeforeReplay);
  assert.equal((await restarted.read())?.version, 3);
  assert.equal(f.database.prepare("SELECT indexed_version, starts_at FROM event_index WHERE id = ?").get(EVENT_ID)?.["indexed_version"], 3);

  const snapshotRow = Schema.decodeUnknownSync(Schema.Struct({ snapshot: Schema.String }))(objDb.prepare("SELECT snapshot FROM event_state WHERE id = 1").get());
  const parsedSnapshot = Schema.decodeUnknownSync(looseStruct({ optional: Schema.optional(Schema.Boolean) }))(JSON.parse(snapshotRow.snapshot));
  const { optional: _removedOptional, ...withoutOptional } = parsedSnapshot;

  objDb.prepare("UPDATE event_state SET snapshot = ? WHERE id = 1").run(JSON.stringify(withoutOptional));
  const { optional: _inputOptional, ...raidInputNoOptional } = moveB;
  const op3 = { memberId: OFFICER, id: "addon:cmd-seed-race", digest: "4".repeat(64) };
  const moveC = { ...raidInputNoOptional, startsAt: "2026-11-18T02:00:00.000Z", endsAt: "2026-11-18T04:00:00.000Z" };

  onRaidOptionalRead = () => {
    const concurrent = new EventStore(objSql).edit(moveC, 3, NOW, { editOperation: op3 });

    assert.ok("event" in concurrent && concurrent.event.version === 4);
  };

  const writesBeforeRace = indexWrites;
  const afterSeedReplay = await makeObject().edit(moveC, 3, NOW, { operation: op3 });

  assert.ok("event" in afterSeedReplay && afterSeedReplay.replayed === true && afterSeedReplay.receipt?.eventVersion === 4 && afterSeedReplay.event.version === 4);
  assert.equal(indexWrites, writesBeforeRace);

  const finalStore = new EventStore(objSql);

  assert.ok("event" in finalStore.transition("cancelled", NOW));
  assert.deepEqual(finalStore.beginRemoval(5), { pending: true });
  finalStore.finishRemoval();
  assert.equal(countRows(objDb, "SELECT COUNT(*) AS total FROM event_edit_receipts"), 0);
});

test("runEventReschedule ignores an extra verified property and still requires EVENT_OBJECT", async t => {
  const f = await openFixture();

  t.after(() => f.database.close());

  const harness = createStoreHarness(makeRaid(), OFFICER);

  t.after(() => harness.db.close());
  const stub = makeStub(harness.store);

  const envWithoutObjects: WithDb<EventRescheduleEnv> = {
    DB: f.d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    EVENT_OBJECT: undefined,
  };

  const request = {
    eventId: EVENT_ID,
    version: 1,
    date: "2026-11-16",
    time: "21:00",
    memberId: OFFICER,
    source: "chat" as const,
    now: NOW,
    verified: {
      access: envWithoutObjects,
      stub: stub.namespace.getByName(EVENT_ID),
      event: harness.store.read(),
      channel: { id: "300000000000000001", name: "raid-signups", type: 0, permission_overwrites: [] },
      actor: actorOf(OFFICER, true),
    },
  };

  const result = await runEffect(envWithoutObjects, runEventReschedule(envWithoutObjects, withDiscordGlobalLimit(makeDiscord(), createDiscordGlobalLimit()), request));

  assert.equal(result.kind, "unavailable_evidence");
  assert.equal(stub.edits.length, 0);
});
