import { collectTsFiles, stripComments } from "./source-files.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { eventTools } from "../src/agent-events.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import { cancelRaidSeriesAction } from "../src/capabilities/event-actions.ts";
import {
  EVENT_CANCEL_SERIES_SOURCES,
  EventCancelSeriesAccess,
  EventCancelSeriesCommitUnknown,
  EventCancelSeriesDenied,
  EventCancelSeriesEvidenceUnavailable,
  EventCancelSeriesRequest,
  eventCancelSeries,
  eventCancelSeriesContract,
  type AuthorizedEventCancelSeries,
  type EventCancelSeriesOutput,
  type EventCancelSeriesFailure,
  type EventCancelSeriesInput,
  type EventCancelSeriesSnapshot,
  type EventCancelSeriesSource,
} from "../src/capabilities/event-cancel-series.ts";
import type { EventActor, EventChannel } from "../src/events-access.ts";
import { runEventCancelSeries, type EventCancelSeriesActionRequest, type EventCancelSeriesEnv } from "../src/events-cancel-series-action.ts";
import { dungeonOptions, decodeEventInput, roleOptions, type EventChange, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { syncRaidRecord } from "../src/events-raid-record.ts";
import { run as runEffect, run as runTestEffect, type WithDb, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";

import { cancelEventSeries, runEventSeriesMaintenance, SeriesCancellationPending, startEventSeries } from "../src/events-series.ts";
import { EventStore } from "../src/events-store.ts";
import { cancelGuildSeries, handleEventApi, type EventAppEnv } from "../src/events.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { cancelGuildRun } from "../src/events-runs.ts";
import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-10-20T18:00:00.000Z";

const WEEK_TWO_READY = "2026-10-30T18:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const OFFICER = "400000000000000002";

const MEMBER = "400000000000000011";

const OUTSIDER = "400000000000000077";

const OWNER = "400000000000000099";

const RAID_CHANNEL = "300000000000000002";

const LFG_CHANNEL = "300000000000000001";

const OTHER_CHANNEL = "300000000000000009";

const OFFICER_ROLE = "600000000000000001";

const BOT_ROLE = "600000000000000002";

const SECRET = "synthetic-event-form-secret-over-32-characters";

const EVENT_ID = "abcdef0123456789";

const SERIES_ID = "0123456789abcdef";

const FULL_PERMISSIONS = String([10n, 11n, 14n, 16n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const VIEW_ONLY_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const errorBodySchema = Schema.Struct({ error: Schema.String });

const eventBodySchema = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  version: positiveInt,
  seriesId: Schema.optional(Schema.String),
  attendees: Schema.Array(Schema.Struct({ memberId: Schema.String, displayName: Schema.String })),
});

const toolReplySchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
  run: Schema.optional(Schema.Struct({
    eventId: Schema.String,
    status: Schema.String,
    version: Schema.Finite,
    repeatsWeekly: Schema.Boolean,
  })),
});

const seriesRowSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  cancel_due_at: Schema.NullOr(Schema.Finite),
});

const raidRowSchema = Schema.Struct({
  event_id: Schema.NullOr(Schema.String),
  status: Schema.String,
});

function makeActor(overrides: Partial<EventActor> = {}): EventActor {
  return {
    memberId: OFFICER,
    displayName: "Officer One",
    roles: [OFFICER_ROLE],
    canManage: true,
    canManageRosters: true,
    isOwner: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<EventCancelSeriesSnapshot> = {}): EventCancelSeriesSnapshot {
  return {
    id: EVENT_ID,
    version: 2,
    status: "published",
    channelId: RAID_CHANNEL,
    seriesId: SERIES_ID,
    ...overrides,
  };
}

function makeServices(
  authorize: (request: { readonly eventId: string; readonly source: EventCancelSeriesSource; readonly now: string }) => Effect.Effect<
    AuthorizedEventCancelSeries,
    EventCancelSeriesDenied | EventCancelSeriesEvidenceUnavailable
  >,
  source: EventCancelSeriesSource = "chat",
  now = NOW,
) {
  return Context.make(EventCancelSeriesRequest, { source }).pipe(
    Context.add(RequestTime, { now }),
    Context.add(EventCancelSeriesAccess, { authorize }),
  );
}

function raidInput(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "raid",
    title: "Karazhan",
    description: "Weekly synthetic raid",
    startsAt: "2026-10-29T01:00:00.000Z",
    endsAt: "2026-10-29T04:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: RAID_CHANNEL,
    status: "published",
    capacity: 10,
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
    createThread: true,
    reminderMinutes: [30],
    ...overrides,
  });
}

function dungeonInput(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "dungeon",
    title: "Deadmines",
    description: "Synthetic dungeon",
    startsAt: "2026-10-29T01:00:00.000Z",
    endsAt: "2026-10-29T02:00:00.000Z",
    timeZone: "America/Chicago",
    channelId: LFG_CHANNEL,
    status: "published",
    capacity: 5,
    options: dungeonOptions,
    createThread: true,
    reminderMinutes: [30],
    ...overrides,
  });
}

interface HarnessHooks {
  onRead?: ((eventId: string, count: number) => GuildEvent | null | undefined | void | Promise<GuildEvent | null | undefined>) | undefined;
  onTransition?: ((eventId: string, status: "published" | "cancelled", count: number) => void) | undefined;
  onDbRun?: ((query: string) => "before_throw" | "after_throw" | { after: Error } | Error | undefined) | undefined;
  onDbFirst?: ((query: string) => Error | undefined) | undefined;
  onTransport?: ((path: string, count: number) => Response | Error | undefined) | undefined;
  officerCanSend?: boolean | undefined;
  botCanSend?: boolean | undefined;
  postCards?: boolean | undefined;
}

function createHarness(initialHooks: HarnessHooks = {}) {
  const { database, d1 } = openMigratedDatabase();

  const hooks: HarnessHooks = {
    officerCanSend: true,
    botCanSend: true,
    postCards: true,
    ...initialHooks,
  };

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer One', 'officer', '[]', ?)").run(OFFICER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Raider One', 'raider', '[]', ?)").run(MEMBER, NOW);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Owner One', 'gm', '[]', ?)").run(OWNER, NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alden', 'Shield', 'warrior', 'protection', 'tank', 1)").run(MEMBER);

  const wrappedDb: D1Database = {
    prepare(query: string): D1PreparedStatement {
      let inner = d1.prepare(query);

      const statement: D1PreparedStatement = {
        bind(...values: D1Value[]) {
          inner = inner.bind(...values);

          return statement;
        },
        async run(): Promise<D1Result> {
          const action = hooks.onDbRun?.(query);

          if (action instanceof Error) throw action;

          if (action === "before_throw") throw new Error(`db run failed: ${query}`);
          const result = await inner.run();

          if (action !== undefined && action !== "after_throw") throw action.after;

          if (action === "after_throw") throw new Error(`db run lost reply: ${query}`);

          return result;
        },
        async first<T extends object>(): Promise<T | null> {
          const error = hooks.onDbFirst?.(query);

          if (error !== undefined) throw error;

          return inner.first<T>();
        },
        all<T extends object>() {
          return inner.all<T>();
        },
      };

      return statement;
    },
  };

  const stores = new Map<string, EventStore>();
  const readCounts = new Map<string, number>();
  const transitionCounts = new Map<string, number>();
  const transportPaths: string[] = [];

  const copied = async (store: EventStore, change: EventChange): Promise<EventChange> => {
    if ("event" in change) {
      if (hooks.postCards !== false && change.event.status === "published") {
        store.savePostRef(`event:${change.event.id}:card`, `${change.event.channelId}:900000000000000001`);
      }

      await runEffect(d1, syncRaidRecord(store.read() ?? change.event, NOW, undefined, { decisionSeq: id => store.memberDecisionSeq(id) }));
    }

    return change;
  };

  const objects: EventNamespace = {
    getByName(id: string): EventObjectStub {
      const store = stores.get(id) ?? new EventStore(sqliteEventSql());
      stores.set(id, store);

      return {
        create: async (eventId, input, creatorId, now, seriesId) => {
          const result = store.create(eventId, input, creatorId, now, seriesId);

          if ("event" in result) {
            await d1.prepare("INSERT OR IGNORE INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)")
              .bind(id, result.event.channelId, result.event.startsAt, result.event.status, result.event.createdAt)
              .run();
          }

          return copied(store, result);
        },
        read: async () => {
          const count = (readCounts.get(id) ?? 0) + 1;
          readCounts.set(id, count);
          const override = await hooks.onRead?.(id, count);

          if (override !== undefined) return override;

          return store.read();
        },
        signup: async (...args) => {
          const result = await runStoreSignupWithProjection(store, d1, ...args);

          return copied(store, result);
        },
        edit: async (...args) => copied(store, store.edit(...args)),
        transition: async (status, now, expectedVersion) => {
          const count = (transitionCounts.get(id) ?? 0) + 1;
          transitionCounts.set(id, count);
          hooks.onTransition?.(id, status, count);

          return copied(store, store.transition(status, now, expectedVersion));
        },
        wake: async () => {},
      };
    },
  };

  const env: WithDb<EventAppEnv> = {
    DB: wrappedDb,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_BOT_TOKEN: "synthetic-bot-token",
    DISCORD_GUILD_ID: GUILD,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE }),
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: RAID_CHANNEL,
    ASSETS: { async fetch() { return new Response("private"); } },
    EVENT_OBJECT: objects,
  };

  const transport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    transportPaths.push(path);
    const override = hooks.onTransport?.(path, transportPaths.length);

    if (override instanceof Error) throw override;

    if (override instanceof Response) return override;

    const memberId = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`, "u").exec(path)?.[1];

    if (memberId === OUTSIDER) return new Response(JSON.stringify({ message: "Unknown Member" }), { status: 404 });

    if (memberId !== undefined) {
      return Response.json({
        user: { id: memberId, username: `Member ${memberId.slice(-2)}` },
        roles: memberId === OFFICER ? [OFFICER_ROLE] : memberId === BOT ? [BOT_ROLE] : [],
      });
    }

    if (path === `/guilds/${GUILD}`) return Response.json({ owner_id: OWNER });

    if (path === `/guilds/${GUILD}/roles`) {
      return Response.json([
        { id: GUILD, permissions: VIEW_ONLY_PERMISSIONS },
        { id: BOT_ROLE, permissions: hooks.botCanSend === false ? VIEW_ONLY_PERMISSIONS : FULL_PERMISSIONS },
        { id: OFFICER_ROLE, permissions: hooks.officerCanSend === false ? VIEW_ONLY_PERMISSIONS : FULL_PERMISSIONS },
      ]);
    }

    if (path === `/guilds/${GUILD}/channels`) {
      return Response.json([
        { id: LFG_CHANNEL, guild_id: GUILD, type: 0, name: "lfg", permission_overwrites: [] },
        { id: RAID_CHANNEL, guild_id: GUILD, type: 0, name: "official-raids", permission_overwrites: [] },
        { id: OTHER_CHANNEL, guild_id: GUILD, type: 0, name: "private-raid", permission_overwrites: [] },
      ]);
    }

    if (path === "/users/@me") return Response.json({ id: BOT });
    throw new Error(`Unexpected transport path: ${path}`);
  };

  async function seedWeeklyRaid(key = "series-key-1", input = raidInput(), until: string | null = null, now = NOW) {
    const started = await runTestEffect(d1, startEventSeries(objects, OFFICER, input, until, key, now));

    assert.ok("event" in started, "expected weekly raid start to succeed");

    return started.event;
  }

  async function seedSingleEvent(id: string, input: EventInput, creatorId = OFFICER, now = NOW) {
    const created = await objects.getByName(id).create(id, input, creatorId, now);

    assert.ok("event" in created, "expected single event creation to succeed");

    return created.event;
  }

  function seriesRows() {
    return Schema.decodeUnknownSync(Schema.Array(seriesRowSchema))(database.prepare("SELECT id, status, cancel_due_at FROM event_series ORDER BY id").all());
  }

  function raidRows() {
    return Schema.decodeUnknownSync(Schema.Array(raidRowSchema))(database.prepare("SELECT event_id, status FROM raids ORDER BY id").all());
  }

  function readEvent(id: string) {
    return stores.get(id)?.read() ?? null;
  }

  function occurrenceIds(seriesId: string) {
    return Array.from(stores.values())
      .map(store => store.read())
      .filter((event): event is GuildEvent => event !== null && event.seriesId === seriesId)
      .sort((left, right) => left.startsAt.localeCompare(right.startsAt))
      .map(event => event.id);
  }

  function resetCounts() {
    readCounts.clear();
    transitionCounts.clear();
    transportPaths.length = 0;
  }

  return {
    database,
    d1,
    wrappedDb,
    env,
    objects,
    transport,
    hooks,
    readCounts,
    transitionCounts,
    transportPaths,
    seedWeeklyRaid,
    seedSingleEvent,
    seriesRows,
    raidRows,
    readEvent,
    occurrenceIds,
    resetCounts,
    close: () => database.close(),
  };
}

test("event-cancel-series capability stays independent and keeps contract metadata", () => {
  const source = readFileSync(new URL("../src/capabilities/event-cancel-series.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0);

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:") && !specifier.startsWith("@sentry/"), `must stay runtime-independent: ${specifier}`);
  }

  assert.equal(eventCancelSeriesContract.name, "event_cancel_series");
  assert.deepEqual(EVENT_CANCEL_SERIES_SOURCES, ["chat", "website", "activity"]);
  assert.deepEqual(eventCancelSeriesContract.annotations, { readOnly: false, destructive: true, idempotent: true, openWorld: false });
  assert.equal(cancelRaidSeriesAction.contract.name, "cancel_raid_series");
});

test("eventCancelSeries rejects invalid input and excess fields before calling authorize", async () => {
  let authorizeCalls = 0;

  const services = makeServices(() => {
    authorizeCalls += 1;

    return Effect.die(new Error("authorize must not run for invalid input"));
  });

  const invalidInputs: readonly Schema.Json[] = [
    {},
    { eventId: "" },
    { eventId: "not-hex" },
    { eventId: EVENT_ID.slice(0, 15) },
    { eventId: `${EVENT_ID}0` },
    { eventId: EVENT_ID.toUpperCase() },
    { eventId: EVENT_ID, version: 1 },
    { eventId: EVENT_ID, extra: true },
    { eventId: EVENT_ID, memberId: OFFICER },
    { eventId: EVENT_ID, source: "website" },
    { eventId: EVENT_ID, now: NOW },
    { eventId: EVENT_ID, canManage: true },
    { eventId: EVENT_ID, seriesId: SERIES_ID },
  ];

  for (const payload of invalidInputs) {
    const result = await run(eventCancelSeries, payload, services);

    assert.ok(Result.isFailure(result), `expected InvalidInput for ${JSON.stringify(payload)}`);
    assert.ok(result.failure instanceof InvalidInput);
  }

  assert.equal(authorizeCalls, 0);
});

test("eventCancelSeries enforces officer, series, status preservation, and already-cancelled delegation", async () => {
  const cancelCalls: string[] = [];

  const okServices = makeServices(request => Effect.succeed({
    actor: makeActor(),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot({ id: request.eventId, status: "published", version: 2 }),
    cancel: apply => {
      cancelCalls.push(`${apply.eventId}:${apply.seriesId}:${apply.now}`);

      return Effect.succeed(makeSnapshot({ id: apply.eventId, status: "cancelled", version: 3 }));
    },
  }), "website", WEEK_TWO_READY);

  const applied = await invoke(eventCancelSeries, { eventId: EVENT_ID }, okServices);

  assert.deepEqual(applied, {
    outcome: "series_cancelled",
    eventId: EVENT_ID,
    seriesId: SERIES_ID,
    source: "website",
    version: 3,
    status: "cancelled",
  });
  assert.deepEqual(cancelCalls, [`${EVENT_ID}:${SERIES_ID}:${WEEK_TWO_READY}`]);

  const ended = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
    actor: makeActor(),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot({ status: "published", version: 2 }),
    cancel: () => Effect.succeed(makeSnapshot({ status: "published", version: 2 })),
  }), "activity"));

  assert.deepEqual(ended, {
    outcome: "series_cancelled",
    eventId: EVENT_ID,
    seriesId: SERIES_ID,
    source: "activity",
    version: 2,
    status: "published",
  });

  let invokedForCancelled = 0;

  await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
    actor: makeActor(),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot({ status: "cancelled", version: 4 }),
    cancel: () => {
      invokedForCancelled += 1;

      return Effect.succeed(makeSnapshot({ status: "cancelled", version: 4 }));
    },
  })));
  assert.equal(invokedForCancelled, 1);

  let blockedCalls = 0;

  const nonOfficer = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
    actor: makeActor({ memberId: MEMBER, roles: [], canManage: false }),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot(),
    cancel: () => {
      blockedCalls += 1;

      return Effect.succeed(makeSnapshot({ status: "cancelled" }));
    },
  })));

  assert.deepEqual(nonOfficer, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "not_allowed",
    status: 403,
    message: "Only a current officer can manage raid events.",
  });
  assert.equal(blockedCalls, 0);

  const single = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
    actor: makeActor(),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot({ seriesId: undefined }),
    cancel: () => {
      blockedCalls += 1;

      return Effect.succeed(makeSnapshot({ status: "cancelled" }));
    },
  })));

  assert.deepEqual(single, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "invalid",
    status: 400,
    message: "This event does not repeat. Cancel it as one event.",
  });
  assert.equal(blockedCalls, 0);

  for (const latest of [null, makeSnapshot({ channelId: LFG_CHANNEL })]) {
    const missingAfter = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
      actor: makeActor(),
      channel: { id: RAID_CHANNEL },
      event: makeSnapshot(),
      cancel: () => Effect.succeed(latest),
    })));

    assert.deepEqual(missingAfter, {
      outcome: "unknown_commit",
      eventId: EVENT_ID,
      source: "chat",
      message: "The weekly raid could not be reloaded after cancellation. Try again.",
    });
  }

  const denied = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.fail(new EventCancelSeriesDenied({
    status: 401,
    reason: "unauthorized",
    message: "Sign in.",
  }))));

  assert.equal(denied.outcome, "refused");
  assert.equal(denied.status, 401);

  const unavailable = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.fail(new EventCancelSeriesEvidenceUnavailable({
    reason: "access",
    message: "Event access could not be checked. Try again.",
  }))));

  assert.deepEqual(unavailable, {
    outcome: "unavailable_evidence",
    eventId: EVENT_ID,
    source: "chat",
    reason: "access",
    message: "Event access could not be checked. Try again.",
  });
  assert.equal("cause" in unavailable, false);

  const unknown = await invoke(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed({
    actor: makeActor(),
    channel: { id: RAID_CHANNEL },
    event: makeSnapshot(),
    cancel: () => Effect.fail(new EventCancelSeriesCommitUnknown({
      reason: "cancel",
      message: "The weekly raid cancellation could not be confirmed.",
    })),
  })));

  assert.deepEqual(unknown, {
    outcome: "unknown_commit",
    eventId: EVENT_ID,
    source: "chat",
    message: "The weekly raid cancellation could not be confirmed.",
  });
  assert.equal("cause" in unknown, false);
});

test("eventCancelSeries defects on broken adapter invariants", async () => {
  const brokenCases: readonly { readonly name: string; readonly authorized: AuthorizedEventCancelSeries; readonly pattern: RegExp }[] = [
    {
      name: "empty memberId",
      authorized: { actor: makeActor({ memberId: " " }), channel: { id: RAID_CHANNEL }, event: makeSnapshot(), cancel: () => Effect.succeed(makeSnapshot()) },
      pattern: /empty memberId/u,
    },
    {
      name: "event id mismatch",
      authorized: { actor: makeActor(), channel: { id: RAID_CHANNEL }, event: makeSnapshot({ id: "1111111111111111" }), cancel: () => Effect.succeed(makeSnapshot()) },
      pattern: /different event/u,
    },
    {
      name: "channel mismatch",
      authorized: { actor: makeActor(), channel: { id: LFG_CHANNEL }, event: makeSnapshot(), cancel: () => Effect.succeed(makeSnapshot()) },
      pattern: /channel for a different event/u,
    },
    {
      name: "invalid seriesId",
      authorized: { actor: makeActor(), channel: { id: RAID_CHANNEL }, event: makeSnapshot({ seriesId: "BAD" }), cancel: () => Effect.succeed(makeSnapshot()) },
      pattern: /invalid seriesId/u,
    },
    {
      name: "reread event id mismatch",
      authorized: { actor: makeActor(), channel: { id: RAID_CHANNEL }, event: makeSnapshot(), cancel: () => Effect.succeed(makeSnapshot({ id: "2222222222222222" })) },
      pattern: /different event/u,
    },
    {
      name: "reread seriesId mismatch",
      authorized: { actor: makeActor(), channel: { id: RAID_CHANNEL }, event: makeSnapshot(), cancel: () => Effect.succeed(makeSnapshot({ seriesId: "3333333333333333" })) },
      pattern: /different series/u,
    },
  ];

  for (const item of brokenCases) {
    await assert.rejects(() => run(eventCancelSeries, { eventId: EVENT_ID }, makeServices(() => Effect.succeed(item.authorized))), item.pattern, item.name);
  }
});

function cancelSeries(harness: ReturnType<typeof createHarness>, request: EventCancelSeriesActionRequest) {
  return runTestEffect(harness.env, runEventCancelSeries(harness.env, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), request));
}

test("runEventCancelSeries handles success, bindings, membership, managedRun refusals, and outages", async t => {
  const harness = createHarness();

  t.after(() => harness.close());
  const first = await harness.seedWeeklyRaid();
  const seriesId = first.seriesId ?? assert.fail("missing seriesId");
  const channel: EventChannel = { id: RAID_CHANNEL, name: "official-raids" };

  const noSecret: WithDb<EventCancelSeriesEnv> = { ...harness.env, FORM_SECRET: "" };
  const noObjects: WithDb<EventCancelSeriesEnv> = { ...harness.env, EVENT_OBJECT: undefined };

  for (const badEnv of [noSecret, noObjects]) {
    const res = await runTestEffect(badEnv, runEventCancelSeries(badEnv, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER,
      eventId: first.id,
      source: "website",
      now: NOW,
      verified: { actor: makeActor(), channel, event: first, stub: harness.objects.getByName(first.id) },
    }));

    assert.equal(res.kind, "unavailable_evidence");
    assert.equal(res.decision.reason, "binding");
  }

  const outsider = await cancelSeries(harness, { memberId: OUTSIDER, eventId: first.id, source: "chat", now: NOW });

  assert.equal(outsider.kind, "refused");
  assert.equal(outsider.decision.status, 403);
  assert.equal(outsider.decision.reason, "not_allowed");

  harness.hooks.onTransport = path => path.includes(`/members/${OFFICER}`) ? new Response("down", { status: 503 }) : undefined;
  const memberOutage = await cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "chat", now: NOW });
  harness.hooks.onTransport = undefined;

  assert.equal(memberOutage.kind, "unavailable_evidence");
  assert.equal(memberOutage.decision.reason, "membership");

  const readBoom = new Error("do read failed");
  harness.hooks.onRead = () => { throw readBoom; };

  const readFailed = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: makeActor(), eventId: first.id, source: "chat", now: NOW });

  harness.hooks.onRead = undefined;

  assert.equal(readFailed.kind, "unavailable_evidence");
  assert.equal(readFailed.decision.reason, "read");
  assert.equal(readFailed.cause, readBoom);

  const accessBoom = new Error("discord channels failed");
  harness.hooks.onTransport = path => path.endsWith("/channels") ? accessBoom : undefined;

  const accessFailed = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: makeActor(), eventId: first.id, source: "chat", now: NOW });

  harness.hooks.onTransport = undefined;

  assert.equal(accessFailed.kind, "unavailable_evidence");
  assert.equal(accessFailed.decision.reason, "access");
  assert.equal(accessFailed.cause, accessBoom);

  const ownDungeon = await harness.seedSingleEvent("dddddddddddddddd", dungeonInput(), MEMBER);

  const memberOwn = await cancelSeries(harness, { memberId: MEMBER, verifiedMember: makeActor({ memberId: MEMBER, roles: [], canManage: false }), eventId: ownDungeon.id, source: "chat", now: NOW });

  assert.equal(memberOwn.kind, "refused");
  assert.equal(memberOwn.decision.status, 403);
  assert.equal(memberOwn.decision.message, "Only a current officer can manage raid events.");

  harness.hooks.officerCanSend = false;

  const noChannel = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: makeActor(), eventId: first.id, source: "chat", now: NOW });

  harness.hooks.officerCanSend = true;

  assert.equal(noChannel.kind, "refused");
  assert.equal(noChannel.decision.status, 403);
  assert.equal(noChannel.decision.message, "You cannot manage this event channel.");

  assert.deepEqual(harness.seriesRows(), [{ id: seriesId, status: "active", cancel_due_at: null }]);

  await assert.rejects(() => cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "website", now: NOW, verified: { actor: makeActor({ memberId: MEMBER }), channel, event: first, stub: harness.objects.getByName(first.id) } }), /does not match memberId/u);

  harness.resetCounts();
  harness.hooks.onTransport = () => { throw new Error("verified path must not call transport"); };

  const verifiedOk = await cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "website", now: NOW, verified: { actor: makeActor(), channel, event: first, stub: harness.objects.getByName(first.id) } });

  harness.hooks.onTransport = undefined;

  assert.equal(verifiedOk.kind, "applied");
  assert.equal(verifiedOk.decision.outcome, "series_cancelled");
  assert.equal(verifiedOk.decision.seriesId, seriesId);
  assert.equal(verifiedOk.event.status, "cancelled");
  assert.equal(harness.transportPaths.length, 0);
  assert.equal(harness.readCounts.get(first.id), 2);
  assert.deepEqual(harness.seriesRows(), [{ id: seriesId, status: "cancelled", cancel_due_at: null }]);
});

test("runEventCancelSeries separates lost reply as unknown_commit and recovers cleanly on retry", async t => {
  const harness = createHarness();

  t.after(() => harness.close());
  const first = await harness.seedWeeklyRaid("loss-key");
  const seriesId = first.seriesId ?? assert.fail("missing seriesId");
  const actor = makeActor();

  await runTestEffect(harness.d1, runEventSeriesMaintenance(harness.objects, WEEK_TWO_READY));
  const [weekOneId, weekTwoId] = harness.occurrenceIds(seriesId);

  assert.ok(weekOneId !== undefined && weekTwoId !== undefined);

  harness.hooks.onDbRun = query => query.startsWith("UPDATE event_series SET status = 'cancelled'") ? "before_throw" : undefined;

  const beforeCommit = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  harness.hooks.onDbRun = undefined;

  assert.equal(beforeCommit.kind, "unknown_commit");
  assert.ok(beforeCommit.cause !== undefined && !(beforeCommit.cause instanceof Error) && beforeCommit.cause.kind === "store");
  assert.ok(beforeCommit.cause.error instanceof D1Failed);
  assert.equal(beforeCommit.cause.error.operation, "event-series.markCancelled");
  assert.deepEqual(harness.seriesRows(), [{ id: seriesId, status: "active", cancel_due_at: null }]);

  harness.hooks.onDbRun = query => query.startsWith("UPDATE event_series SET status = 'cancelled'") ? "after_throw" : undefined;

  const afterUpdate = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  harness.hooks.onDbRun = undefined;

  assert.equal(afterUpdate.kind, "unknown_commit");
  assert.equal(harness.seriesRows()[0]?.status, "cancelled");
  assert.equal(harness.seriesRows()[0]?.cancel_due_at, Date.parse(NOW));

  harness.hooks.onDbFirst = query => query.includes("FROM event_series WHERE id = ? AND status = 'cancelled'") ? new Error("select lost reply") : undefined;

  const afterSelect = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  harness.hooks.onDbFirst = undefined;

  assert.equal(afterSelect.kind, "unknown_commit");
  assert.equal(harness.seriesRows()[0]?.cancel_due_at, Date.parse(NOW));

  harness.hooks.onTransition = id => {
    if (id === weekOneId) throw new Error("transition lost reply");
  };

  const midTransition = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  harness.hooks.onTransition = undefined;

  assert.equal(midTransition.kind, "unknown_commit");
  assert.equal(harness.seriesRows()[0]?.cancel_due_at, Date.parse(NOW));
  assert.equal(harness.readEvent(weekOneId)?.status, "published");

  harness.resetCounts();
  const rereadBoom = new Error("reread lost reply");
  harness.hooks.onRead = (id, count) => {
    if (id === weekTwoId && count === 2) throw rereadBoom;
  };

  const rereadFailed = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  harness.hooks.onRead = undefined;

  assert.equal(rereadFailed.kind, "unknown_commit");
  assert.equal(rereadFailed.cause, rereadBoom);
  assert.match(rereadFailed.decision.message, /reloaded after cancellation/u);
  assert.deepEqual(harness.seriesRows(), [{ id: seriesId, status: "cancelled", cancel_due_at: null }]);
  assert.equal(harness.readEvent(weekOneId)?.status, "cancelled");
  assert.equal(harness.readEvent(weekTwoId)?.status, "cancelled");

  const recovered = await cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: weekTwoId, source: "chat", now: NOW });

  assert.equal(recovered.kind, "applied");
  assert.equal(recovered.event.status, "cancelled");
  assert.equal(recovered.decision.status, "cancelled");
  assert.equal(first.id, weekOneId);
});

test("runEventCancelSeries keeps an unconfirmed outcome when reread finds null and rethrows LeaseLost", async t => {
  const harness = createHarness();

  t.after(() => harness.close());
  const first = await harness.seedWeeklyRaid("null-reread");
  const actor = makeActor();
  const channel: EventChannel = { id: RAID_CHANNEL, name: "official-raids" };

  harness.hooks.onRead = () => { throw new LeaseLost("lease lost read"); };

  await assert.rejects(() => cancelSeries(harness, { memberId: OFFICER, verifiedMember: actor, eventId: first.id, source: "chat", now: NOW }), LeaseLost);
  harness.hooks.onRead = undefined;

  harness.hooks.onDbRun = () => new LeaseLost("lease lost db");
  await assert.rejects(() => cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "website", now: NOW, verified: { actor, channel, event: first, stub: harness.objects.getByName(first.id) } }), LeaseLost);
  harness.hooks.onDbRun = undefined;

  harness.resetCounts();
  harness.hooks.onRead = (id, count) => {
    if (id === first.id && count === 2) throw new LeaseLost("lease lost reread");
  };

  await assert.rejects(() => cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "website", now: NOW, verified: { actor, channel, event: first, stub: harness.objects.getByName(first.id) } }), LeaseLost);

  harness.resetCounts();
  harness.hooks.onRead = (id, count) => id === first.id && count === 1 ? null : undefined;

  const vanished = await cancelSeries(harness, { memberId: OFFICER, eventId: first.id, source: "website", now: NOW, verified: { actor, channel, event: first, stub: harness.objects.getByName(first.id) } });

  harness.hooks.onRead = undefined;

  assert.equal(vanished.kind, "unknown_commit");
  assert.equal(vanished.decision.message, "The weekly raid could not be reloaded after cancellation. Try again.");
});

test("single-event independence, ended target preservation, cancelled-week stop, and unposted card access", async t => {
  const harness = createHarness({ postCards: false, botCanSend: false });

  t.after(() => harness.close());
  const actor = makeActor();
  const seriesA = await harness.seedWeeklyRaid("series-a");
  const seriesB = await harness.seedWeeklyRaid("series-b", raidInput({ title: "Gruul", startsAt: "2026-10-30T01:00:00.000Z", endsAt: "2026-10-30T04:00:00.000Z" }));
  const single = await harness.seedSingleEvent("5555555555555555", raidInput({ title: "One-off" }));
  const seriesAId = seriesA.seriesId ?? assert.fail("missing seriesA id");
  const seriesBId = seriesB.seriesId ?? assert.fail("missing seriesB id");

  await runTestEffect(harness.d1, runEventSeriesMaintenance(harness.objects, WEEK_TWO_READY));
  const [a1, a2] = harness.occurrenceIds(seriesAId);
  const [b1] = harness.occurrenceIds(seriesBId);

  assert.ok(a1 !== undefined && a2 !== undefined && b1 !== undefined);

  const oneWeek = await runEffect(harness.env, cancelGuildRun(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, a1, 1, NOW));

  assert.ok("event" in oneWeek && oneWeek.event.status === "cancelled");
  assert.equal(harness.seriesRows().find(row => row.id === seriesAId)?.status, "active");
  assert.equal(harness.readEvent(a2)?.status, "published");

  const singleRefused = await runEffect(harness.env, cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, single.id, NOW));

  assert.deepEqual(singleRefused, { error: "This event does not repeat. Cancel it as one event.", status: 400 });
  assert.equal(harness.readEvent(single.id)?.status, "published");

  const stoppedA = await runEffect(harness.env, cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, a1, WEEK_TWO_READY));

  assert.ok("event" in stoppedA && stoppedA.event.status === "cancelled");
  assert.equal(harness.seriesRows().find(row => row.id === seriesAId)?.status, "cancelled");
  assert.equal(harness.readEvent(a2)?.status, "cancelled");
  assert.equal(harness.seriesRows().find(row => row.id === seriesBId)?.status, "active");
  assert.equal(harness.readEvent(single.id)?.status, "published");

  const [bWeek1, bWeek2] = harness.occurrenceIds(seriesBId);

  assert.ok(bWeek1 !== undefined && bWeek2 !== undefined);
  const afterB1End = "2026-10-30T20:00:00.000Z";
  const stoppedB = await runEffect(harness.env, cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, bWeek1, afterB1End));

  assert.ok("event" in stoppedB && stoppedB.event.status === "published");
  assert.equal(harness.seriesRows().find(row => row.id === seriesBId)?.status, "cancelled");
  assert.equal(harness.readEvent(bWeek2)?.status, "cancelled");

  await runTestEffect(harness.d1, runEventSeriesMaintenance(harness.objects, "2026-11-10T18:00:00.000Z"));
  assert.equal(harness.occurrenceIds(seriesAId).length, 2);
  assert.equal(harness.occurrenceIds(seriesBId).length, 2);
});

function postCancel(h: ReturnType<typeof createHarness>, id: string, actor: EventActor, surface: "website" | "activity", init: RequestInit, env = h.env) {
  return runEffect(h.env, handleEventApi(
    new Request(`https://tiger.test/events/api/raids/${id}/cancel-series`, init),
    env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor, csrfToken: "csrf", surface },
  ));
}

test("HTTP cancel-series avoids double read, keeps retry {}, returns 503 on outage/unknown commit, and names attendees", async t => {
  const harness = createHarness();

  t.after(() => harness.close());
  const actor = makeActor();
  const single = await harness.seedSingleEvent("6666666666666666", raidInput({ title: "Single Raid" }));
  const weekly = await harness.seedWeeklyRaid("http-series");
  const seriesId = weekly.seriesId ?? assert.fail("missing seriesId");

  await harness.objects.getByName(weekly.id).signup(MEMBER, "Raider One", "tank", NOW);

  harness.resetCounts();

  const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  const singleRes = await postCancel(harness, single.id, actor, "website", json);

  assert.equal(singleRes.status, 400);
  assert.deepEqual(Schema.decodeUnknownSync(errorBodySchema)(await singleRes.json()), { error: "This event does not repeat. Cancel it as one event." });
  assert.equal(harness.readCounts.get(single.id), 1);
  assert.equal(harness.transportPaths.filter(path => path.endsWith("/channels")).length, 2);

  const noSecretRes = await postCancel(harness, weekly.id, actor, "website", json, { ...harness.env, FORM_SECRET: "" });

  assert.equal(noSecretRes.status, 503);

  harness.hooks.onDbRun = query => query.startsWith("UPDATE event_series SET status = 'cancelled'") ? "before_throw" : undefined;

  const failedRes = await postCancel(harness, weekly.id, actor, "website", json);

  harness.hooks.onDbRun = undefined;

  assert.equal(failedRes.status, 503);

  harness.resetCounts();

  const retryPlain = await postCancel(harness, weekly.id, actor, "website", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });

  assert.equal(retryPlain.status, 200);
  const body = Schema.decodeUnknownSync(eventBodySchema)(await retryPlain.json());

  assert.equal(body.status, "cancelled");
  assert.equal(body.seriesId, seriesId);
  assert.equal(body.attendees[0]?.displayName, "Alden Shield");
  assert.equal(harness.readCounts.get(weekly.id), 3);
  assert.equal(harness.transportPaths.filter(path => path.endsWith("/channels")).length, 2);

  const retryJson = await postCancel(harness, weekly.id, actor, "activity", json);

  assert.equal(retryJson.status, 200);

  harness.resetCounts();
  harness.hooks.onRead = (id, count) => {
    if (id === weekly.id && count === 2) throw new Error("http reread lost");
  };

  const reread503 = await postCancel(harness, weekly.id, actor, "website", json);

  harness.hooks.onRead = undefined;

  assert.equal(reread503.status, 503);

  const retryEmpty = await postCancel(harness, weekly.id, actor, "website", { method: "POST" });

  assert.equal(retryEmpty.status, 200);
});

test("website, activity, cancelGuildSeries, and chat cancel_raid_series produce equivalent outcomes", async () => {
  type Surface = "website" | "activity" | "direct" | "chat";

  const surfaces: readonly Surface[] = ["website", "activity", "direct", "chat"];

  type Scenario = "allowed" | "repeat" | "non_officer" | "no_channel" | "single" | "missing";

  const scenarios: readonly Scenario[] = ["allowed", "repeat", "non_officer", "no_channel", "single", "missing"];

  async function runScenario(surface: Surface, scenario: Scenario) {
    const harness = createHarness();

    try {
      const weekly = await harness.seedWeeklyRaid("eq-series");
      const seriesId = weekly.seriesId ?? assert.fail("missing seriesId");
      const single = await harness.seedSingleEvent("7777777777777777", raidInput({ title: "Single" }));

      const targetId = Match.value(scenario).pipe(
        Match.when("single", () => single.id),
        Match.when("missing", () => "8888888888888888"),
        Match.orElse(() => weekly.id),
      );

      const caller = scenario === "non_officer"
        ? makeActor({ memberId: MEMBER, displayName: "Raider One", roles: [], canManage: false, canManageRosters: false })
        : makeActor();

      if (scenario === "no_channel") harness.hooks.officerCanSend = false;

      const invokeOnce = async () => {
        if (surface === "website" || surface === "activity") {
          const response = await runEffect(harness.env, handleEventApi(
            new Request(`https://tiger.test/events/api/raids/${targetId}/cancel-series`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            }),
            harness.env,
            withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()),
            NOW,
            { actor: caller, csrfToken: "csrf", surface },
          ));

          if (response.ok) {
            const parsed = Schema.decodeUnknownSync(eventBodySchema)(await response.json());

            return { ok: true as const, status: parsed.status, error: null };
          }

          return { ok: false as const, status: response.status, error: Schema.decodeUnknownSync(errorBodySchema)(await response.json()).error };
        }

        if (surface === "direct") {
          const result = await runEffect(harness.env, cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), caller, targetId, NOW));

          return "event" in result
            ? { ok: true as const, status: result.event.status, error: null }
            : { ok: false as const, status: result.status, error: result.error };
        }

        const tool = (effectTools(harness.env, eventTools(harness.env, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), { requester: caller.memberId, now: NOW, requestId: "req-1" })))
          .find(item => item.definition.function.name === "cancel_raid_series") ?? assert.fail("missing tool");

        const reply = Schema.decodeUnknownSync(toolReplySchema)(JSON.parse(await runPure(tool.run(JSON.stringify({ eventId: targetId })))));

        if (reply.error !== undefined) {
          return { ok: false as const, status: "refused", error: reply.error.replace(/ Nothing was changed\.$/u, "") };
        }

        assert.equal(reply.outcome, "series_cancelled");

        return { ok: true as const, status: reply.run?.status ?? null, error: null };
      };

      if (scenario === "repeat") {
        const first = await invokeOnce();

        assert.equal(first.ok, true);
      }

      const outcome = await invokeOnce();

      return {
        ok: outcome.ok,
        status: outcome.status,
        error: outcome.error,
        seriesStatus: harness.seriesRows().find(row => row.id === seriesId)?.status ?? null,
        weeklyStatus: harness.readEvent(weekly.id)?.status ?? null,
        singleStatus: harness.readEvent(single.id)?.status ?? null,
        raidStatus: harness.raidRows().find(row => row.event_id === weekly.id)?.status ?? null,
      };
    } finally {
      harness.close();
    }
  }

  for (const scenario of scenarios) {
    const results = new Map<Surface, Awaited<ReturnType<typeof runScenario>>>();

    for (const surface of surfaces) {
      results.set(surface, await runScenario(surface, scenario));
    }

    const website = results.get("website") ?? assert.fail("missing website");
    const activity = results.get("activity") ?? assert.fail("missing activity");
    const direct = results.get("direct") ?? assert.fail("missing direct");
    const chat = results.get("chat") ?? assert.fail("missing chat");

    assert.deepEqual(activity, website, `${scenario}: activity matches website`);
    assert.deepEqual(direct, website, `${scenario}: cancelGuildSeries matches website`);
    assert.equal(chat.ok, website.ok, `${scenario}: chat ok matches website`);
    assert.equal(chat.error, website.error, `${scenario}: chat error matches website`);
    assert.equal(chat.seriesStatus, website.seriesStatus, `${scenario}: chat seriesStatus matches website`);
    assert.equal(chat.weeklyStatus, website.weeklyStatus, `${scenario}: chat weeklyStatus matches website`);
    assert.equal(chat.singleStatus, website.singleStatus, `${scenario}: chat singleStatus matches website`);
    assert.equal(chat.raidStatus, website.raidStatus, `${scenario}: chat raidStatus matches website`);

    if (website.ok) {
      assert.equal(chat.status, website.status, `${scenario}: chat event status matches website`);
    }
  }
});

test("cancelGuildSeries rejects invalid eventId with 400 and preserves cause on unknown_commit", async t => {
  const harness = createHarness();

  t.after(() => harness.close());
  const actor = makeActor();
  const weekly = await harness.seedWeeklyRaid("direct-invalid");

  const invalid = await runEffect(harness.env, cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, "not-valid", NOW));

  assert.deepEqual(invalid, { error: "Give the eventId of one week of the raid from guild_runs.", status: 400 });

  const boom = new Error("series db down");
  harness.hooks.onDbRun = () => boom;
  const seriesFailure = await runEffect(harness.env, Effect.result(cancelGuildSeries(harness.env, harness.objects, withDiscordGlobalLimit(harness.transport, createDiscordGlobalLimit()), actor, weekly.id, NOW)));

  assert.ok(Result.isFailure(seriesFailure));
  assert.ok(seriesFailure.failure instanceof D1Failed);
  assert.equal(seriesFailure.failure.operation, "event-series.markCancelled");
  assert.equal(seriesFailure.failure.cause, boom);
  harness.hooks.onDbRun = undefined;
});

test("one unavailable week does not block older weeks or restart the cancellation scan", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const first = await h.seedWeeklyRaid();
  const seriesId = first.seriesId ?? assert.fail("missing series");

  await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, WEEK_TWO_READY));
  const second = h.occurrenceIds(seriesId)[1] ?? assert.fail("missing second week");

  h.resetCounts();
  h.hooks.onRead = id => {
    if (id === second) throw new Error("week unavailable");
  };

  await assert.rejects(runTestEffect(h.d1, cancelEventSeries(h.objects, seriesId, NOW)), /week unavailable/u);
  assert.equal(h.readEvent(first.id)?.status, "cancelled");
  assert.equal(h.readEvent(second)?.status, "published");
  assert.notEqual(h.seriesRows()[0]?.cancel_due_at, null);

  h.hooks.onRead = undefined;
  h.resetCounts();
  await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, WEEK_TWO_READY));
  assert.deepEqual([...h.readCounts], [[second, 1]]);
  assert.equal(h.readEvent(second)?.status, "cancelled");
  assert.equal(h.seriesRows()[0]?.cancel_due_at, null);
});

test("weekly cancellation bounds each pass and resumes across gaps without rereading completed weeks", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const first = await h.seedWeeklyRaid();
  const seriesId = first.seriesId ?? assert.fail("missing series");

  h.database.prepare("UPDATE event_series SET next_index = 68 WHERE id = ?").run(seriesId);
  h.resetCounts();

  const request = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER, verifiedMember: makeActor(), eventId: first.id, source: "website", now: NOW,
  }));

  assert.equal(request.kind, "unknown_commit");
  assert.match(request.decision.message, /Maintenance will finish/u);
  assert.ok(h.readCounts.size <= 17);
  assert.notEqual(h.seriesRows()[0]?.cancel_due_at, null);
  const scanned = new Set(h.readCounts.keys());

  scanned.delete(first.id);

  for (let pass = 1; pass <= 6 && h.seriesRows()[0]?.cancel_due_at !== null; pass++) {
    h.resetCounts();
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, new Date(Date.parse(NOW) + pass * 60_000).toISOString()));
    assert.ok(h.readCounts.size > 0 && h.readCounts.size <= 16);

    for (const id of h.readCounts.keys()) {
      assert.equal(scanned.has(id), false);
      scanned.add(id);
    }
  }

  assert.equal(scanned.size, 69);
  assert.equal(h.readEvent(first.id)?.status, "cancelled");
  assert.equal(h.seriesRows()[0]?.cancel_due_at, null);
  h.resetCounts();
  await runTestEffect(h.d1, cancelEventSeries(h.objects, seriesId, NOW));
  assert.equal(h.readCounts.size, 0);
});

test("a delayed pass cannot replace newer cancellation progress at the same timestamp", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const first = await h.seedWeeklyRaid();
  const seriesId = first.seriesId ?? assert.fail("missing series");

  h.database.prepare("UPDATE event_series SET next_index = 32 WHERE id = ?").run(seriesId);
  let overlaps = 0;

  h.hooks.onRead = async () => {
    h.hooks.onRead = undefined;
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, NOW));
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, NOW));
    overlaps++;
  };

  await assert.rejects(runTestEffect(h.d1, cancelEventSeries(h.objects, seriesId, NOW)), /Maintenance will finish/u);
  assert.equal(overlaps, 1);
  h.resetCounts();
  await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, NOW));
  assert.deepEqual([...h.readCounts], [[first.id, 1]]);
  assert.equal(h.seriesRows()[0]?.cancel_due_at, null);
});

test("a failed cancellation checkpoint keeps the work due and a lost acknowledgement preserves progress", async t => {
  for (const fault of ["before_throw", "after_throw"] as const) {
    const h = createHarness();

    t.after(() => h.close());
    const first = await h.seedWeeklyRaid();
    const seriesId = first.seriesId ?? assert.fail("missing series");

    h.database.prepare("UPDATE event_series SET next_index = 16 WHERE id = ?").run(seriesId);
    h.hooks.onDbRun = query => query.startsWith("UPDATE event_series SET cancel_progress") ? fault : undefined;
    await assert.rejects(runTestEffect(h.wrappedDb, cancelEventSeries(h.objects, seriesId, NOW)), /db run/u);
    assert.notEqual(h.seriesRows()[0]?.cancel_due_at, null);
    h.hooks.onDbRun = undefined;
    h.resetCounts();
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, NOW));
    assert.equal(h.readCounts.size, fault === "before_throw" ? 16 : 1);
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, NOW));
    assert.equal(h.readEvent(first.id)?.status, "cancelled");
    assert.equal(h.seriesRows()[0]?.cancel_due_at, null);
  }
});

function findSeriesCancelDispatches(files: readonly { readonly path: string; readonly source: string }[]) {
  const found: { readonly path: string; readonly count: number }[] = [];

  for (const file of files) {
    if (file.path === "events-series.ts") continue;
    const matches = stripComments(file.source).match(/\bcancelEventSeries\s*\(/gu);

    if (matches !== null && matches.length > 0) {
      found.push({ path: file.path, count: matches.length });
    }
  }

  return found;
}

function hasModuleLevelLet(code: string): boolean {
  return /^let\s+/gmu.test(code);
}

function hasNonConstAssertion(code: string): boolean {
  const withoutImports = code.replace(/^\s*import\b[\s\S]*?;/gmu, "");

  return /\bas\s+(?!const\b)/u.test(withoutImports);
}

test("bot source removes the evaluateEventCancelSeries bypass and keeps series cancellation dispatch in events-cancel-series-action", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files = collectTsFiles(srcRoot);

  assert.deepEqual(findSeriesCancelDispatches(files), [{ path: "events-cancel-series-action.ts", count: 1 }]);

  const routesCode = stripComments(readFileSync(join(srcRoot, "events.ts"), "utf8"));

  assert.equal(/\bcancelEventSeries\s*\(/u.test(routesCode), false, "events.ts must not call cancelEventSeries directly");
  assert.match(routesCode, /\brunEventCancelSeries\b/u, "events.ts must route series cancellation through runEventCancelSeries");

  const adapterCode = stripComments(readFileSync(join(srcRoot, "events-cancel-series-action.ts"), "utf8"));

  assert.equal(/\b(?:evaluateEventCancelSeries|EventCancelSeriesRuntime|EventCancelSeriesProblem|EventCancelSeriesApplied|runSync|runFork)\b/u.test(adapterCode), false);
  assert.equal(/\bEffect\.runPromise\b/u.test(adapterCode), false);
  assert.equal(hasNonConstAssertion(adapterCode), false, "adapter must not cast snapshots or causes");
  assert.equal(hasModuleLevelLet(adapterCode), false, "adapter must hold no module-level mutable state");
  assert.match(adapterCode, /\brunEffect\s*\(\s*eventCancelSeries\b/u);
  assert.match(adapterCode, /\bEventCancelSeriesRequest\b/u);
  assert.match(adapterCode, /\bEventCancelSeriesAccess\b/u);
  assert.match(adapterCode, /\bRequestTime\b/u);

  const capabilityCode = stripComments(readFileSync(join(srcRoot, "capabilities/event-cancel-series.ts"), "utf8"));

  assert.equal(/events-cancel-series-action|bot-run-state|\b(?:evaluateEventCancelSeries|EventCancelSeriesRuntime|EventCancelSeriesProblem|EventCancelSeriesApplied|decideEventCancelSeries|decodeUnknownEffect|InvalidInput)\b/u.test(capabilityCode), false);
  assert.equal(/\bcause\s*:/u.test(capabilityCode), false, "capability tagged errors must not carry raw causes");
  assert.equal(Object.hasOwn(EventCancelSeriesEvidenceUnavailable.fields, "cause"), false);
  assert.equal(Object.hasOwn(EventCancelSeriesCommitUnknown.fields, "cause"), false);
});

const PRIVATE_CONTRACT_KEYS = ["actor", "event", "attendees", "displayName", "roles", "cause", "title", "description"] as const;

function assertNoPrivateKeys(value: EventCancelSeriesOutput | EventCancelSeriesFailure, label: string) {
  for (const key of PRIVATE_CONTRACT_KEYS) {
    assert.equal(key in value, false, `${label} must not expose ${key}`);
  }
}

test("production entry points run eventCancelSeries.handler once per valid request, skip it on invalid input, and keep contract values private", async t => {
  const originalHandler = eventCancelSeries.handler;
  const entries: string[] = [];

  t.mock.method(eventCancelSeries, "handler", (input: EventCancelSeriesInput) =>
    Effect.gen(function*() {
      const { source } = yield* EventCancelSeriesRequest;
      entries.push(source);

      return yield* originalHandler(input).pipe(
        Effect.tap(output => Effect.sync(() => { assertNoPrivateKeys(output, `output(${source})`); })),
        Effect.tapError(failure => Effect.sync(() => { assertNoPrivateKeys(failure, `failure(${source})`); })),
      );
    }),
  );

  const h = createHarness();

  t.after(() => h.close());
  const weeklyA = await h.seedWeeklyRaid("pin-a");
  const weeklyB = await h.seedWeeklyRaid("pin-b", raidInput({ title: "Gruul Pin" }));
  const single = await h.seedSingleEvent("9999999999999999", raidInput({ title: "Single Pin" }));
  const channel: EventChannel = { id: RAID_CHANNEL, name: "official-raids" };
  const actor = makeActor();

  const excess = await run(
    eventCancelSeries,
    { eventId: weeklyA.id, extra: true },
    makeServices(() => Effect.die(new Error("authorize must not run on excess field"))),
  );

  assert.ok(Result.isFailure(excess) && excess.failure instanceof InvalidInput);

  let dbReadsOnInvalid = 0;

  h.hooks.onDbFirst = () => {
    dbReadsOnInvalid += 1;

    return undefined;
  };

  h.hooks.onDbRun = () => {
    dbReadsOnInvalid += 1;

    return undefined;
  };

  h.resetCounts();

  const malformedIds = ["", "not-hex", EVENT_ID.slice(0, 15), `${EVENT_ID}0`, EVENT_ID.toUpperCase(), "abcdef012345678g", ` ${EVENT_ID} `] as const;

  for (const badId of malformedIds) {
    const invalid = await runTestEffect(h.env, runEventCancelSeries({ ...h.env, FORM_SECRET: "", EVENT_OBJECT: undefined }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
        memberId: OFFICER,
        eventId: badId,
        source: "website",
        now: NOW,
        verified: { actor: makeActor({ memberId: MEMBER }), channel, event: weeklyA, stub: h.objects.getByName(weeklyA.id) },
      }));

    assert.equal(invalid.kind, "invalid", `expected invalid for ${JSON.stringify(badId)}`);
  }

  const directInvalid = await runEffect(h.env, cancelGuildSeries(h.env, h.objects, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), actor, "not-valid", NOW));

  assert.deepEqual(directInvalid, { error: "Give the eventId of one week of the raid from guild_runs.", status: 400 });

  const httpInvalid = await runEffect(h.env, handleEventApi(
    new Request("https://tiger.test/events/api/raids/not-hex/cancel-series", { method: "POST", body: "{}" }),
    h.env,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    NOW,
    { actor, csrfToken: "csrf", surface: "website" },
  ));

  assert.equal(httpInvalid.status, 404);

  const chatTool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: OFFICER, now: NOW, requestId: "req-pin" })))
    .find(item => item.definition.function.name === "cancel_raid_series") ?? assert.fail("missing tool");

  const chatBadId = Schema.decodeUnknownSync(toolReplySchema)(JSON.parse(await runPure(chatTool.run(JSON.stringify({ eventId: "not-hex" })))));

  assert.ok(chatBadId.error !== undefined);
  const chatExcess = Schema.decodeUnknownSync(toolReplySchema)(JSON.parse(await runPure(chatTool.run(JSON.stringify({ eventId: weeklyA.id, extra: true })))));

  assert.ok(chatExcess.error !== undefined);

  h.hooks.onDbFirst = undefined;
  h.hooks.onDbRun = undefined;
  assert.equal(entries.length, 0);
  assert.equal(dbReadsOnInvalid, 0, "invalid inputs must not touch D1");
  assert.equal(h.readCounts.size, 0, "invalid inputs must not read event objects");
  assert.equal(h.transportPaths.length, 0, "invalid inputs must not call Discord transport");

  const noSecret = await runTestEffect(h.env, runEventCancelSeries({ ...h.env, FORM_SECRET: "" }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyA.id,
    source: "website",
    now: NOW,
    verified: { actor, channel, event: weeklyA, stub: h.objects.getByName(weeklyA.id) },
  }));

  assert.equal(noSecret.kind, "unavailable_evidence");
  assert.deepEqual(entries.splice(0), ["website"]);
  assert.equal("cause" in noSecret, false);

  await assert.rejects(() => runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyA.id,
    source: "website",
    now: NOW,
    verified: { actor: makeActor({ memberId: MEMBER }), channel, event: weeklyA, stub: h.objects.getByName(weeklyA.id) },
  })), /does not match memberId/u);
  assert.deepEqual(entries.splice(0), ["website"]);

  await assert.rejects(() => runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyB.id,
    source: "website",
    now: NOW,
    verified: { actor, channel, event: weeklyA, stub: h.objects.getByName(weeklyA.id) },
  })), /different event/u);
  assert.deepEqual(entries.splice(0), ["website"]);

  const memberRefused = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    verifiedMember: makeActor({ memberId: MEMBER, roles: [], canManage: false }),
    eventId: weeklyA.id,
    source: "chat",
    now: NOW,
  }));

  assert.equal(memberRefused.kind, "refused");
  assert.deepEqual(entries.splice(0), ["chat"]);
  assert.equal(memberRefused.decision.status, 403);

  const singleRefused = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    eventId: single.id,
    source: "activity",
    now: NOW,
  }));

  assert.equal(singleRefused.kind, "refused");
  assert.deepEqual(entries.splice(0), ["activity"]);
  assert.equal(singleRefused.decision.status, 400);

  const lostReplyBoom = new Error("pin lost reply");
  h.hooks.onDbRun = query => query.startsWith("UPDATE event_series SET status = 'cancelled'") ? { after: lostReplyBoom } : undefined;

  const lost = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyA.id,
    source: "website",
    now: NOW,
    verified: { actor, channel, event: weeklyA, stub: h.objects.getByName(weeklyA.id) },
  }));

  h.hooks.onDbRun = undefined;
  assert.equal(lost.kind, "unknown_commit");
  assert.deepEqual(entries.splice(0), ["website"]);
  assert.ok(lost.cause !== undefined && !(lost.cause instanceof Error) && lost.cause.kind === "store");
  assert.ok(lost.cause.error instanceof D1Failed);
  assert.equal(lost.cause.error.operation, "event-series.markCancelled");
  assert.equal(lost.cause.error.cause, lostReplyBoom);
  assert.notEqual(h.seriesRows().find(row => row.id === weeklyA.seriesId)?.cancel_due_at, null);

  const webRecovered = await postCancel(h, weeklyA.id, actor, "website", { method: "POST", body: "{}" });

  assert.equal(webRecovered.status, 200);
  assert.deepEqual(entries.splice(0), ["website"]);
  assert.equal(h.seriesRows().find(row => row.id === weeklyA.seriesId)?.cancel_due_at, null);

  const actOk = await postCancel(h, weeklyA.id, actor, "activity", { method: "POST", body: "{}" });

  assert.equal(actOk.status, 200);
  assert.deepEqual(entries.splice(0), ["activity"]);

  const directOk = await runEffect(h.env, cancelGuildSeries(h.env, h.objects, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), actor, weeklyA.id, NOW));

  assert.ok("event" in directOk && directOk.event.status === "cancelled");
  assert.deepEqual(entries.splice(0), ["chat"]);

  const chatOk = Schema.decodeUnknownSync(toolReplySchema)(JSON.parse(await runPure(chatTool.run(JSON.stringify({ eventId: weeklyA.id })))));

  assert.equal(chatOk.outcome, "series_cancelled");
  assert.deepEqual(entries.splice(0), ["chat"]);

  const seriesBId = weeklyB.seriesId ?? assert.fail("missing seriesBId");

  h.database.prepare("UPDATE event_series SET next_index = 68 WHERE id = ?").run(seriesBId);

  const pending = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyB.id,
    source: "website",
    now: NOW,
    verified: { actor, channel, event: weeklyB, stub: h.objects.getByName(weeklyB.id) },
  }));

  assert.equal(pending.kind, "unknown_commit");
  assert.deepEqual(entries.splice(0), ["website"]);
  assert.ok(pending.cause !== undefined && !(pending.cause instanceof Error) && pending.cause.kind === "store");
  assert.ok(pending.cause.error instanceof D1Failed);
  assert.ok(pending.cause.error.cause instanceof SeriesCancellationPending);

  for (let pass = 1; pass <= 6 && h.seriesRows().find(row => row.id === seriesBId)?.cancel_due_at !== null; pass += 1) {
    await runTestEffect(h.d1, runEventSeriesMaintenance(h.objects, new Date(Date.parse(NOW) + pass * 60_000).toISOString()));
  }

  assert.equal(h.seriesRows().find(row => row.id === seriesBId)?.cancel_due_at, null);

  const afterMaintenance = await runTestEffect(h.env, runEventCancelSeries(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: weeklyB.id,
    source: "chat",
    now: NOW,
    verified: { actor, channel, event: weeklyB, stub: h.objects.getByName(weeklyB.id) },
  }));

  assert.equal(afterMaintenance.kind, "applied");
  assert.deepEqual(entries.splice(0), ["chat"]);
  assert.equal(afterMaintenance.event.status, "cancelled");
});

test("interleaved runEventCancelSeries calls isolate full snapshots, private causes, non-exception failures, and LeaseLost", async t => {
  const h = createHarness();

  t.after(() => h.close());
  const seriesA = await h.seedWeeklyRaid("iso-a", raidInput({ title: "Karazhan Alpha", description: "Alpha raid notes" }));
  const seriesB = await h.seedWeeklyRaid("iso-b", raidInput({ title: "Gruul Beta", description: "Beta raid notes" }));
  const seriesE = await h.seedWeeklyRaid("iso-e", raidInput({ title: "Magtheridon Epsilon" }));
  const seriesF = await h.seedWeeklyRaid("iso-f", raidInput({ title: "SSC Zeta" }));
  const seriesG = await h.seedWeeklyRaid("iso-g", raidInput({ title: "TK Eta" }));
  const seriesM = await h.seedWeeklyRaid("iso-m", raidInput({ title: "Hyjal Mu" }));
  const singleK = await h.seedSingleEvent("aaaaaaaaaaaaaaaa", raidInput({ title: "Single Kappa" }));
  const channel: EventChannel = { id: RAID_CHANNEL, name: "official-raids" };

  await h.objects.getByName(seriesA.id).signup(MEMBER, "Raider One", "tank", NOW);
  await h.objects.getByName(seriesB.id).signup(OWNER, "Owner One", "healer", NOW);
  const freshA = h.readEvent(seriesA.id) ?? assert.fail("missing freshA");
  const freshB = h.readEvent(seriesB.id) ?? assert.fail("missing freshB");

  const actorA: EventActor = makeActor({
    memberId: OFFICER,
    displayName: "Officer Alpha",
    roles: [OFFICER_ROLE, "600000000000000010"],
    canManage: true,
    canManageRosters: true,
    isOwner: false,
  });

  const actorB: EventActor = makeActor({
    memberId: OWNER,
    displayName: "Owner Beta",
    roles: [OFFICER_ROLE, "600000000000000020"],
    canManage: true,
    canManageRosters: false,
    isOwner: true,
  });

  const actorE = makeActor({ memberId: OFFICER, displayName: "Officer Epsilon" });
  const aEntered = deferred();
  const aRelease = deferred();
  const cEntered = deferred();
  const cRelease = deferred();
  const dEntered = deferred();
  const dRelease = deferred();
  const eEntered = deferred();
  const eRelease = deferred();
  const fEntered = deferred();
  const fRelease = deferred();
  const lEntered = deferred();
  const lRelease = deferred();

  const causeRead = new Error("isolated read failure");
  const causeAccess = new Error("isolated access failure");
  const causeDb = new Error("isolated db lost reply");
  const causeReread = new Error("isolated reread failure");
  const leaseBoom = new LeaseLost("isolated lease lost");

  const wrapStub = (id: string, onRead: (inner: EventObjectStub) => Promise<GuildEvent | null>): EventObjectStub => {
    const inner = h.objects.getByName(id);

    return { ...inner, read: () => onRead(inner) };
  };

  const baseEnv: WithDb<EventCancelSeriesEnv> = { ...h.env, DB: h.d1 };

  const callA = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: actorA.memberId,
    eventId: freshA.id,
    source: "website",
    now: NOW,
    verified: {
      actor: actorA,
      channel,
      event: freshA,
      stub: wrapStub(freshA.id, async inner => {
        aEntered.resolve();
        await aRelease.promise;

        return inner.read();
      }),
    },
  }));

  const callC = runTestEffect(baseEnv, runEventCancelSeries({
      ...baseEnv,
      EVENT_OBJECT: {
        getByName: id => wrapStub(id, async () => {
          cEntered.resolve();
          await cRelease.promise;
          throw causeRead;
        }),
      },
    }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorA, eventId: seriesA.id, source: "chat", now: NOW }));

  const callD = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;

      if (path.endsWith("/channels")) {
        dEntered.resolve();
        await dRelease.promise;
        throw causeAccess;
      }

      return h.transport(input, init);
    }, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: actorA, eventId: seriesA.id, source: "chat", now: NOW }));

  const makeUpdateDb = (onUpdate: (inner: D1PreparedStatement) => Promise<D1Result>): D1Database => ({
    prepare(query: string): D1PreparedStatement {
      const inner = h.d1.prepare(query);

      if (!query.startsWith("UPDATE event_series SET status = 'cancelled'")) return inner;

      const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...values) => wrap(stmt.bind(...values)),
        run: () => onUpdate(stmt),
        first: () => stmt.first(),
        all: () => stmt.all(),
      });

      return wrap(inner);
    },
  });

  const callE = runTestEffect(makeUpdateDb(async stmt => {
    await stmt.run();
    eEntered.resolve();
    await eRelease.promise;
    throw causeDb;
  }), runEventCancelSeries(
    baseEnv,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    {
      memberId: actorE.memberId,
      eventId: seriesE.id,
      source: "website",
      now: NOW,
      verified: { actor: actorE, channel, event: seriesE, stub: h.objects.getByName(seriesE.id) },
    },
  ));

  const callF = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: seriesF.id,
    source: "website",
    now: NOW,
    verified: {
      actor: actorA,
      channel,
      event: seriesF,
      stub: wrapStub(seriesF.id, async () => {
        fEntered.resolve();
        await fRelease.promise;
        throw causeReread;
      }),
    },
  }));

  const callL = runTestEffect(makeUpdateDb(async () => {
    lEntered.resolve();
    await lRelease.promise;

    return Promise.reject(undefined);
  }), runEventCancelSeries(
    baseEnv,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    {
      memberId: OFFICER,
      eventId: seriesF.id,
      source: "website",
      now: NOW,
      verified: { actor: actorA, channel, event: seriesF, stub: h.objects.getByName(seriesF.id) },
    },
  ));

  await Promise.all([aEntered.promise, cEntered.promise, dEntered.promise, eEntered.promise, fEntered.promise, lEntered.promise]);

  const resB = await runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: actorB.memberId,
    eventId: freshB.id,
    source: "activity",
    now: NOW,
    verified: { actor: actorB, channel, event: freshB, stub: h.objects.getByName(freshB.id) },
  }));

  assert.equal(resB.kind, "applied");
  assert.equal(resB.actor, actorB);
  assert.equal(resB.event.id, freshB.id);
  assert.equal(resB.event.title, "Gruul Beta");
  assert.equal(resB.event.description, "Beta raid notes");
  assert.equal(resB.event.status, "cancelled");
  assert.equal(resB.event.attendees.length, 1);
  assert.equal(resB.event.attendees[0]?.memberId, OWNER);

  const callG = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: seriesG.id,
    source: "website",
    now: NOW,
    verified: { actor: actorA, channel, event: seriesG, stub: wrapStub(seriesG.id, async () => null) },
  }));

  const callH = runTestEffect(baseEnv, runEventCancelSeries({ ...baseEnv, FORM_SECRET: "" }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: seriesG.id,
    source: "website",
    now: NOW,
    verified: { actor: actorA, channel, event: seriesG, stub: h.objects.getByName(seriesG.id) },
  }));

  const callI = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(async () => new Response("down", { status: 503 }), createDiscordGlobalLimit()), { memberId: OFFICER, eventId: seriesG.id, source: "chat", now: NOW }));

  const callJ = runTestEffect(makeUpdateDb(async () => { throw leaseBoom; }), runEventCancelSeries(
    baseEnv,
    withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()),
    {
      memberId: OFFICER,
      eventId: seriesG.id,
      source: "website",
      now: NOW,
      verified: { actor: actorA, channel, event: seriesG, stub: h.objects.getByName(seriesG.id) },
    },
  )).then(() => "resolved" as const, error => error);

  const callK = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: singleK.id,
    source: "website",
    now: NOW,
    verified: { actor: actorA, channel, event: singleK, stub: h.objects.getByName(singleK.id) },
  }));

  const callM = runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    eventId: seriesM.id,
    source: "website",
    now: NOW,
    verified: {
      actor: actorA,
      channel,
      event: seriesM,
      stub: wrapStub(seriesM.id, async inner => {
        const current = await inner.read();

        return current === null ? null : { ...current, channelId: LFG_CHANNEL };
      }),
    },
  }));

  cRelease.resolve();
  dRelease.resolve();
  eRelease.resolve();
  fRelease.resolve();
  lRelease.resolve();

  const [resC, resD, resE, resF, resG, resH, resI, resJ, resK, resL, resM] = await Promise.all([
    callC, callD, callE, callF, callG, callH, callI, callJ, callK, callL, callM,
  ]);

  aRelease.resolve();
  const resA = await callA;

  assert.equal(resA.kind, "applied");
  assert.equal(resA.actor, actorA);
  assert.equal(resA.event.id, freshA.id);
  assert.equal(resA.event.title, "Karazhan Alpha");
  assert.equal(resA.event.description, "Alpha raid notes");
  assert.equal(resA.event.seriesId, freshA.seriesId);
  assert.equal(resA.event.status, "cancelled");
  assert.equal(resA.event.attendees.length, 1);
  assert.equal(resA.event.attendees[0]?.memberId, MEMBER);

  assert.equal(resC.kind, "unavailable_evidence");
  assert.equal(resC.decision.reason, "read");
  assert.equal(resC.cause, causeRead);

  assert.equal(resD.kind, "unavailable_evidence");
  assert.equal(resD.decision.reason, "access");
  assert.equal(resD.cause, causeAccess);

  assert.equal(resE.kind, "unknown_commit");
  assert.deepEqual(Object.keys(resE).sort(), ["cause", "decision", "kind"]);
  assert.ok(resE.cause !== undefined && !(resE.cause instanceof Error) && resE.cause.kind === "store");
  assert.ok(resE.cause.error instanceof D1Failed);
  assert.equal(resE.cause.error.operation, "event-series.markCancelled");
  assert.equal(resE.cause.error.cause, causeDb);

  assert.equal(resF.kind, "unknown_commit");
  assert.equal(resF.cause, causeReread);

  assert.equal(resG.kind, "unknown_commit");
  assert.equal("cause" in resG, false);

  assert.equal(resH.kind, "unavailable_evidence");
  assert.equal(resH.decision.reason, "binding");
  assert.equal("cause" in resH, false);

  assert.equal(resI.kind, "unavailable_evidence");
  assert.equal(resI.decision.reason, "membership");
  assert.equal("cause" in resI, false);

  assert.equal(resJ, leaseBoom);

  assert.equal(resK.kind, "refused");
  assert.equal(resK.decision.status, 400);
  assert.equal("cause" in resK, false);

  assert.equal(resL.kind, "unknown_commit");
  assert.ok(resL.cause !== undefined && !(resL.cause instanceof Error) && resL.cause.kind === "store");
  assert.ok(resL.cause.error instanceof D1Failed);
  assert.equal(resL.cause.error.operation, "event-series.markCancelled");
  assert.equal(resL.cause.error.cause, undefined);

  assert.equal(resM.kind, "unknown_commit");
  assert.equal("cause" in resM, false);
  assert.equal("event" in resM, false);
  assert.equal("actor" in resM, false);

  const recoveredE = await runTestEffect(baseEnv, runEventCancelSeries(baseEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: actorE.memberId,
    eventId: seriesE.id,
    source: "website",
    now: NOW,
    verified: { actor: actorE, channel, event: seriesE, stub: h.objects.getByName(seriesE.id) },
  }));

  assert.equal(recoveredE.kind, "applied");
  assert.equal(recoveredE.actor, actorE);
  assert.equal(recoveredE.event.title, "Magtheridon Epsilon");
  assert.equal(recoveredE.event.status, "cancelled");
  assert.equal(h.seriesRows().find(row => row.id === seriesE.seriesId)?.cancel_due_at, null);
});
