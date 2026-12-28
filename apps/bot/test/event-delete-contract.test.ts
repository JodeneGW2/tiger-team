import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { eventTools } from "../src/agent-events.ts";
import { InvalidInput } from "../src/capabilities/contract.ts";
import {
  EVENT_DELETE_SOURCES,
  EventDeleteAccess,
  EventDeleteCommitUnknown,
  EventDeleteDenied,
  EventDeleteEvidenceUnavailable,
  EventDeleteOwner,
  EventDeleteRequest,
  eventDelete,
  eventDeleteContract,
  type AuthorizedEventDelete,
  type EventDeleteAccessRequest,
  type EventDeleteApplyRequest,
  type EventDeleteCalendarRequest,
  type EventDeleteChannel,
  type EventDeleteOwnerResult,
  type EventDeleteSource,
} from "../src/capabilities/event-delete.ts";
import type { EventActor, EventChannel } from "../src/events-access.ts";
import { type EventRemoval, type GuildEvent } from "../src/events-domain.ts";
import { runEventDelete, type EventDeleteEnv } from "../src/events-delete-action.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { RAID_OFFICER_ONLY } from "../src/events-runs.ts";
import type { EventStore } from "../src/events-store.ts";
import { deleteGuildRun, handleEventApi, type EventAppEnv } from "../src/events.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { openEventStore, type SeedKind, type SeedOptions } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, invokeCapability as invoke, projectCapability as projection, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const EVENT_ID = "0123456789abcdef";

const OTHER_EVENT_ID = "fedcba9876543210";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000001";

const OTHER_CHANNEL_ID = "300000000000000002";

const BOT_ID = "100000000000000001";

const OFFICER_ROLE_ID = "500000000000000001";

const ORGANIZER_ID = "400000000000000001";

const OTHER_ID = "400000000000000002";

const OFFICER_ID = "400000000000000003";

const OWNER_ID = "400000000000000004";

const SECRET = "synthetic-form-secret-with-more-than-32-characters";

const T0 = "2026-12-16T18:00:00.000Z";

const T1 = "2026-12-16T18:05:00.000Z";

const VIEW_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const FULL_PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const errorPayloadSchema = Schema.Struct({ error: Schema.String });

const removedPayloadSchema = Schema.Struct({ removed: Schema.Literal(true) });

function actorOf(memberId: string, canManage = false, roles: readonly string[] = [], isOwner = false): EventActor {
  return { memberId, displayName: `Member ${memberId.slice(-1)}`, roles, canManage, isOwner };
}

function createStoreHarness() {
  return openEventStore({
    kind: "dungeon",
    status: "cancelled",
    creator: kind => kind === "general" || kind === "raid" ? OFFICER_ID : ORGANIZER_ID,
  });
}

interface ServiceOptions {
  readonly store: EventStore;
  readonly source?: EventDeleteSource | undefined;
  readonly actor?: EventActor | undefined;
  readonly channel?: EventDeleteChannel | undefined;
  readonly hasCopies?: boolean | undefined;
  readonly authorize?: ((request: EventDeleteAccessRequest) => Effect.Effect<AuthorizedEventDelete, EventDeleteDenied | EventDeleteEvidenceUnavailable>) | undefined;
  readonly hasCalendarCopies?: ((request: EventDeleteCalendarRequest) => Effect.Effect<boolean, EventDeleteEvidenceUnavailable>) | undefined;
  readonly remove?: ((request: EventDeleteApplyRequest) => Effect.Effect<EventDeleteOwnerResult, EventDeleteEvidenceUnavailable | EventDeleteCommitUnknown>) | undefined;
}

function completeStoreRemoval(store: EventStore, expectedVersion: number): EventRemoval {
  const started = store.beginRemoval(expectedVersion);

  if (!("pending" in started)) return started;
  store.finishRemoval();

  return { removed: true };
}

function buildServices(options: ServiceOptions) {
  const source = options.source ?? "chat";
  const actor = options.actor ?? actorOf(ORGANIZER_ID, false);
  const channel = options.channel ?? { id: CHANNEL_ID };
  const authCalls: EventDeleteAccessRequest[] = [];
  const calendarCalls: EventDeleteCalendarRequest[] = [];
  const ownerCalls: EventDeleteApplyRequest[] = [];

  const services = Context.make(EventDeleteRequest, { source }).pipe(
    Context.add(EventDeleteAccess, {
      authorize: request => {
        authCalls.push(request);

        if (options.authorize !== undefined) return options.authorize(request);
        const snapshot = options.store.read();

        if (snapshot === null) {
          return Effect.fail(new EventDeleteDenied({ status: 404, reason: "not_found", message: "Event not found." }));
        }

        return Effect.succeed({ actor, channel, event: snapshot });
      },
      hasCalendarCopies: request => {
        calendarCalls.push(request);

        if (options.hasCalendarCopies !== undefined) return options.hasCalendarCopies(request);

        return Effect.succeed(options.hasCopies ?? false);
      },
    }),
    Context.add(EventDeleteOwner, {
      remove: request => {
        ownerCalls.push(request);

        if (options.remove !== undefined) return options.remove(request);

        return Effect.succeed(completeStoreRemoval(options.store, request.expectedVersion));
      },
    }),
  );

  return { services, authCalls, calendarCalls, ownerCalls };
}

function failingStatement(buildError: () => Error): D1PreparedStatement {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    first: async () => { throw buildError(); },
    all: async () => { throw buildError(); },
    run: async () => { throw buildError(); },
  };

  return statement;
}

interface AdapterFixtureOptions {
  readonly seed?: SeedOptions | null | undefined;
  readonly cardPosted?: boolean | undefined;
  readonly channelVisible?: boolean | undefined;
  readonly botCanPost?: boolean | undefined;
  readonly memberCanManageChannel?: boolean | undefined;
  readonly memberStatus?: { readonly [memberId: string]: 200 | 404 | 503 } | undefined;
  readonly calendarCopy?: boolean | undefined;
  readonly omitRemove?: boolean | undefined;
  readonly failRead?: (() => Error) | undefined;
  readonly failChannels?: (() => Error) | undefined;
  readonly failCalendar?: (() => Error) | undefined;
  readonly failRemove?: ((count: number, store: EventStore) => Error | undefined) | undefined;
  readonly beforeRemove?: ((count: number, store: EventStore) => void) | undefined;
}

function createAdapterFixture(options: AdapterFixtureOptions = {}) {
  const harness = createStoreHarness();
  const { d1, database } = openMigratedDatabase();
  const seeded = options.seed === null ? null : harness.seed(options.seed);
  const discordPaths: string[] = [];
  const readArgs: boolean[] = [];
  const removeArgs: number[] = [];
  let calendarQueries = 0;
  let removeCount = 0;
  const botCanPost = options.botCanPost ?? true;
  const cardPosted = options.cardPosted ?? false;

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Owner', 'gm', '[]', ?)").run(OWNER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other', 'raider', '[]', ?)").run(OTHER_ID, T0);

  if (options.calendarCopy === true) {
    database.prepare("INSERT INTO event_calendar_connections (member_id, connection_id, credentials, expires_at, connected_at) VALUES (?, 'test', 'synthetic', ?, ?)").run(ORGANIZER_ID, T1, T0);
    database.prepare("INSERT INTO event_calendar_sync (member_id, calendar_id, event_id, google_event_id) VALUES (?, 'calendar', ?, 'copy')").run(ORGANIZER_ID, seeded?.id ?? EVENT_ID);
  }

  const wrappedDb: D1Database = {
    prepare: query => {
      if (query.includes("event_calendar_sync")) {
        calendarQueries += 1;

        if (options.failCalendar !== undefined) return failingStatement(options.failCalendar);
      }

      return d1.prepare(query);
    },
    batch: statements => d1.batch(statements),
  };

  const unused = async (): Promise<never> => {
    throw new Error("Unexpected event stub call during deletion.");
  };

  const withCardFlag = (snapshot: GuildEvent): GuildEvent => (cardPosted ? { ...snapshot, cardPosted: true } : snapshot);

  const stubFor = (name: string): EventObjectStub => {
    const base: EventObjectStub = {
      create: unused,
      signup: unused,
      edit: unused,
      transition: unused,
      wake: unused,
      read: async (forRemoval = false) => {
        readArgs.push(forRemoval);

        if (options.failRead !== undefined) throw options.failRead();

        if (name !== (seeded?.id ?? EVENT_ID)) return null;

        if (!forRemoval && harness.store.deletion() !== null) return null;
        const snapshot = harness.store.read();

        return snapshot === null ? null : withCardFlag(snapshot);
      },
    };

    if (options.omitRemove === true) return base;

    async function remove(this: EventObjectStub, expectedVersion: number) {
      assert.equal(this, boundStub, "stub.remove must keep its receiver binding");
      removeCount += 1;
      removeArgs.push(expectedVersion);
      options.beforeRemove?.(removeCount, harness.store);

      const injected = options.failRemove?.(removeCount, harness.store);

      if (injected !== undefined) throw injected;

      return completeStoreRemoval(harness.store, expectedVersion);
    }

    for (const name of ["call", "apply", "bind"]) Object.defineProperty(remove, name, { value: undefined });
    const boundStub: EventObjectStub = { ...base, remove };

    return boundStub;
  };

  const objects: EventNamespace = { getByName: stubFor };

  const transport: typeof fetch = async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace("/api/v10", "");
    discordPaths.push(path);

    if (path === `/guilds/${GUILD_ID}/roles`) {
      if (options.failChannels !== undefined) throw options.failChannels();

      return Response.json([
        { id: GUILD_ID, permissions: options.channelVisible === false ? "0" : VIEW_PERMISSIONS },
        { id: OFFICER_ROLE_ID, permissions: options.channelVisible === false ? "0" : options.memberCanManageChannel === false ? VIEW_PERMISSIONS : FULL_PERMISSIONS },
      ]);
    }

    if (path === `/guilds/${GUILD_ID}/channels`) {
      const overwrites = botCanPost === false
        ? [{ id: BOT_ID, type: 1, allow: VIEW_PERMISSIONS, deny: String(1n << 11n) }]
        : [{ id: BOT_ID, type: 1, allow: FULL_PERMISSIONS, deny: "0" }];

      return Response.json([{ id: CHANNEL_ID, guild_id: GUILD_ID, name: "events", type: 0, permission_overwrites: overwrites }]);
    }

    if (path === "/users/@me") return Response.json({ id: BOT_ID });

    if (path === `/guilds/${GUILD_ID}/members/${BOT_ID}`) return Response.json({ user: { id: BOT_ID }, roles: [] });

    if (path === `/guilds/${GUILD_ID}`) return Response.json({ owner_id: OWNER_ID });

    if (path.startsWith(`/guilds/${GUILD_ID}/members/`)) {
      const memberId = path.slice(`/guilds/${GUILD_ID}/members/`.length);
      const status = options.memberStatus?.[memberId] ?? 200;

      if (status !== 200) return new Response(null, { status });

      return Response.json({
        user: { id: memberId, username: `member-${memberId.slice(-1)}` },
        roles: memberId === OFFICER_ID || memberId === OWNER_ID ? [OFFICER_ROLE_ID] : [],
      });
    }

    throw new Error(`Unexpected Discord path: ${path}`);
  };

  const env: WithDb<EventAppEnv> = {
    DB: wrappedDb,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE_ID, gm: OFFICER_ROLE_ID }),
    EVENT_OBJECT: objects,
    ASSETS: { fetch: async () => new Response("unused", { status: 404 }) },
  };

  return {
    env,
    objects,
    transport,
    harness,
    database,
    seeded,
    discordPaths,
    readArgs,
    removeArgs,
    calendarQueries: () => calendarQueries,
    removeCount: () => removeCount,
    close: () => {
      harness.db.close();
      database.close();
    },
  };
}

test("event-delete capability stays independent of bot adapters and runtime bindings", () => {
  const source = readFileSync(new URL("../src/capabilities/event-delete.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0, "capability module must declare imports");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `capability must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:"), `capability must stay runtime-independent: ${specifier}`);
  }

  assert.equal(eventDeleteContract.name, "event_delete");
  assert.deepEqual(EVENT_DELETE_SOURCES, ["chat", "website", "activity"]);
  assert.deepEqual(eventDeleteContract.annotations, { readOnly: false, destructive: true, idempotent: true, openWorld: false });
});

test("eventDelete rejects invalid input and excess fields before calling access or owner services", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seed();

  const invalidInputs: readonly Schema.Json[] = [
    {},
    { eventId: EVENT_ID },
    { version: 2 },
    { eventId: "not-hex", version: 2 },
    { eventId: EVENT_ID.toUpperCase(), version: 2 },
    { eventId: EVENT_ID, version: 0 },
    { eventId: EVENT_ID, version: -1 },
    { eventId: EVENT_ID, version: 1.5 },
    { eventId: EVENT_ID, version: "2" },
    { eventId: EVENT_ID, version: 2, extra: true },
    { eventId: EVENT_ID, version: 2, confirm: true },
    { eventId: EVENT_ID, version: 2, memberId: OFFICER_ID },
    { eventId: EVENT_ID, version: 2, source: "website" },
    { eventId: EVENT_ID, version: 2, now: T1 },
    { eventId: EVENT_ID, version: 2, canManage: true },
    { eventId: EVENT_ID, version: 2, channelId: CHANNEL_ID },
    { eventId: EVENT_ID, version: 2, expectedVersion: 2 },
  ];

  for (const payload of invalidInputs) {
    const ctx = buildServices({ store: harness.store });
    const result = await run(eventDelete, payload, ctx.services);

    assert.ok(Result.isFailure(result), `expected invalid input failure for ${JSON.stringify(payload)}`);
    assert.ok(result.failure instanceof InvalidInput);
    assert.equal(ctx.authCalls.length, 0);
    assert.equal(ctx.calendarCalls.length, 0);
    assert.equal(ctx.ownerCalls.length, 0);
  }
});

test("eventDelete enforces organizer, officer, access denial, and unavailable evidence before calendar or owner calls", async t => {
  const other = actorOf(OTHER_ID, false);
  const organizer = actorOf(ORGANIZER_ID, false);
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);

  const roleCases: readonly { readonly kind: SeedKind; readonly creatorId: string; readonly actor: EventActor; readonly message: string }[] = [
    { kind: "dungeon", creatorId: ORGANIZER_ID, actor: other, message: "Only the run organizer or a current officer can change this run." },
    { kind: "battleground", creatorId: ORGANIZER_ID, actor: other, message: "Only the run organizer or a current officer can change this run." },
    { kind: "unofficial_raid", creatorId: ORGANIZER_ID, actor: other, message: "Only the run organizer or a current officer can change this run." },
    { kind: "raid", creatorId: ORGANIZER_ID, actor: organizer, message: RAID_OFFICER_ONLY },
    { kind: "general", creatorId: ORGANIZER_ID, actor: organizer, message: "Only a current officer can change this event." },
  ];

  for (const entry of roleCases) {
    const harness = createStoreHarness();

    t.after(() => harness.db.close());
    const seeded = harness.seed({ kind: entry.kind, creatorId: entry.creatorId, status: "cancelled" });
    const ctx = buildServices({ store: harness.store, actor: entry.actor });
    const decision = await invoke(eventDelete, { eventId: EVENT_ID, version: seeded.version }, ctx.services);

    assert.deepEqual(decision, {
      outcome: "refused",
      eventId: EVENT_ID,
      source: "chat",
      reason: "not_allowed",
      status: 403,
      message: entry.message,
    }, entry.kind);
    assert.equal(ctx.calendarCalls.length, 0, entry.kind);
    assert.equal(ctx.ownerCalls.length, 0, entry.kind);
    assert.equal(harness.store.deletion(), null, entry.kind);
  }

  const baseHarness = createStoreHarness();

  t.after(() => baseHarness.db.close());
  baseHarness.seed({ kind: "dungeon", status: "cancelled" });

  for (const denied of [
    { status: 401 as const, reason: "unauthorized" as const, message: "Sign in with Discord." },
    { status: 403 as const, reason: "not_allowed" as const, message: "You cannot manage this event channel." },
    { status: 404 as const, reason: "not_found" as const, message: "Event not found." },
  ]) {
    const ctx = buildServices({
      store: baseHarness.store,
      authorize: () => Effect.fail(new EventDeleteDenied(denied)),
    });

    assert.deepEqual(
      await invoke(eventDelete, { eventId: EVENT_ID, version: 2 }, ctx.services),
      { outcome: "refused", eventId: EVENT_ID, source: "chat", ...denied },
    );
    assert.equal(ctx.calendarCalls.length, 0);
    assert.equal(ctx.ownerCalls.length, 0);
  }

  const unavailableAuth = buildServices({
    store: baseHarness.store,
    authorize: () => Effect.fail(new EventDeleteEvidenceUnavailable({ reason: "access", message: "Event access could not be checked. Try again." })),
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: 2 }, unavailableAuth.services),
    { outcome: "unavailable_evidence", eventId: EVENT_ID, source: "chat", reason: "access", message: "Event access could not be checked. Try again." },
  );
  assert.equal(unavailableAuth.calendarCalls.length, 0);
  assert.equal(unavailableAuth.ownerCalls.length, 0);

  for (const allowed of [
    { kind: "dungeon" as const, actor: organizer },
    { kind: "battleground" as const, actor: organizer },
    { kind: "unofficial_raid" as const, actor: organizer },
    { kind: "raid" as const, actor: officer },
    { kind: "dungeon" as const, actor: officer },
  ]) {
    const harness = createStoreHarness();

    t.after(() => harness.db.close());
    const seeded = harness.seed({ kind: allowed.kind, status: "cancelled" });
    const project = projection(eventDelete);
    const ctx = buildServices({ store: harness.store, actor: allowed.actor });
    const projected = await project({ eventId: EVENT_ID, version: seeded.version }, ctx.services);

    assert.ok(Result.isSuccess(projected), `${allowed.kind}:${allowed.actor.memberId}`);
    assert.deepEqual(projected.success.json, {
      outcome: "deleted",
      eventId: EVENT_ID,
      source: "chat",
      version: seeded.version,
      removed: true,
    });
    assert.equal(harness.store.deletion(), "complete");
  }
});

test("eventDelete preserves check order across kind, status, version, calendar copy, missing remove, and owner errors", async t => {
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);

  for (const entry of [
    { kind: "general" as const, status: "cancelled" as const },
    { kind: "general" as const, status: "draft" as const },
    { kind: "dungeon" as const, status: "published" as const },
    { kind: "battleground" as const, status: "published" as const },
    { kind: "raid" as const, status: "published" as const },
  ]) {
    const harness = createStoreHarness();

    t.after(() => harness.db.close());
    const seeded = harness.seed({ kind: entry.kind, status: entry.status });
    const ctx = buildServices({ store: harness.store, actor: officer, hasCopies: true });
    const decision = await invoke(eventDelete, { eventId: EVENT_ID, version: seeded.version + 1 }, ctx.services);

    assert.deepEqual(decision, {
      outcome: "refused",
      eventId: EVENT_ID,
      source: "chat",
      reason: "conflict",
      status: 409,
      message: entry.kind === "raid" ? "Cancel the raid before you delete it." : "Only a cancelled dungeon or battleground run can be deleted.",
    }, `${entry.kind}:${entry.status}`);
    assert.equal(ctx.calendarCalls.length, 0);
    assert.equal(ctx.ownerCalls.length, 0);
  }

  const staleHarness = createStoreHarness();

  t.after(() => staleHarness.db.close());
  const cancelled = staleHarness.seed({ kind: "dungeon", status: "cancelled" });
  const staleCtx = buildServices({ store: staleHarness.store, hasCopies: true });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version + 1 }, staleCtx.services),
    { outcome: "refused", eventId: EVENT_ID, source: "chat", reason: "stale", status: 409, message: "The run changed. Reload it before deletion." },
  );
  assert.equal(staleCtx.calendarCalls.length, 0);
  assert.equal(staleCtx.ownerCalls.length, 0);

  const calendarCtx = buildServices({
    store: staleHarness.store,
    hasCopies: true,
    remove: () => Effect.fail(new EventDeleteEvidenceUnavailable({ reason: "remove_unavailable", message: "Run deletion is not available yet." })),
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, calendarCtx.services),
    { outcome: "refused", eventId: EVENT_ID, source: "chat", reason: "conflict", status: 409, message: "Remove this run from linked calendars before deletion." },
  );
  assert.equal(calendarCtx.calendarCalls.length, 1);
  assert.equal(calendarCtx.ownerCalls.length, 0);

  const calendarUnavailable = buildServices({
    store: staleHarness.store,
    hasCalendarCopies: () => Effect.fail(new EventDeleteEvidenceUnavailable({ reason: "calendar", message: "Linked calendars could not be checked. Try again." })),
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, calendarUnavailable.services),
    { outcome: "unavailable_evidence", eventId: EVENT_ID, source: "chat", reason: "calendar", message: "Linked calendars could not be checked. Try again." },
  );
  assert.equal(calendarUnavailable.ownerCalls.length, 0);

  const missingRemove = buildServices({
    store: staleHarness.store,
    remove: () => Effect.fail(new EventDeleteEvidenceUnavailable({ reason: "remove_unavailable", message: "Run deletion is not available yet." })),
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, missingRemove.services),
    { outcome: "unavailable_evidence", eventId: EVENT_ID, source: "chat", reason: "remove_unavailable", message: "Run deletion is not available yet." },
  );
  assert.equal(staleHarness.store.deletion(), null);

  for (const ownerError of [
    { error: "The run changed. Reload it before deletion.", status: 409 as const, reason: "stale" as const },
    { error: "Remove this run from linked calendars before deletion.", status: 409 as const, reason: "conflict" as const },
    { error: "Only a cancelled dungeon or battleground run can be deleted.", status: 409 as const, reason: "conflict" as const },
    { error: "Event not found.", status: 404 as const, reason: "not_found" as const },
  ]) {
    const ctx = buildServices({
      store: staleHarness.store,
      remove: () => Effect.succeed({ error: ownerError.error, status: ownerError.status }),
    });

    assert.deepEqual(
      await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, ctx.services),
      { outcome: "refused", eventId: EVENT_ID, source: "chat", reason: ownerError.reason, status: ownerError.status, message: ownerError.error },
    );
  }

  const unknownCommit = buildServices({
    store: staleHarness.store,
    remove: () => Effect.fail(new EventDeleteCommitUnknown({ message: "The deletion could not be confirmed." })),
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, unknownCommit.services),
    { outcome: "unknown_commit", eventId: EVENT_ID, source: "chat", message: "The deletion could not be confirmed." },
  );

  const concurrentComplete = buildServices({
    store: staleHarness.store,
    authorize: () => Effect.succeed({ actor: officer, channel: { id: CHANNEL_ID }, event: cancelled }),
    remove: request => {
      assert.deepEqual(staleHarness.store.beginRemoval(request.expectedVersion), { pending: true });
      staleHarness.store.finishRemoval();

      return Effect.succeed(completeStoreRemoval(staleHarness.store, request.expectedVersion));
    },
  });

  assert.deepEqual(
    await invoke(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, concurrentComplete.services),
    { outcome: "deleted", eventId: EVENT_ID, source: "chat", version: cancelled.version, removed: true },
  );
});

test("eventDelete dies on broken adapter invariants and stays equivalent across declared sources", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  const cancelled = harness.seed({ kind: "dungeon", status: "cancelled" });
  const officer = actorOf(OFFICER_ID, true);

  await assert.rejects(
    run(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: actorOf("   ", true), channel: { id: CHANNEL_ID }, event: cancelled }),
    }).services),
    /empty memberId/u,
  );

  await assert.rejects(
    run(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: officer, channel: { id: CHANNEL_ID }, event: { ...cancelled, id: OTHER_EVENT_ID } }),
    }).services),
    /snapshot for a different event/u,
  );

  await assert.rejects(
    run(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: officer, channel: { id: OTHER_CHANNEL_ID }, event: cancelled }),
    }).services),
    /channel for a different event/u,
  );

  const withoutChannel = { actor: officer, channel: { id: CHANNEL_ID }, event: cancelled };

  Reflect.deleteProperty(withoutChannel, "channel");

  const missingChannel = buildServices({
    store: harness.store,
    authorize: () => Effect.succeed(withoutChannel),
  });

  await assert.rejects(
    run(eventDelete, { eventId: EVENT_ID, version: cancelled.version }, missingChannel.services),
    /channel for a different event/u,
  );
  assert.equal(missingChannel.ownerCalls.length, 0);

  const normalizedAllowed: Array<Omit<Awaited<ReturnType<typeof invoke<typeof eventDeleteContract, never>>>, "source">> = [];
  const normalizedRefused: Array<Omit<Awaited<ReturnType<typeof invoke<typeof eventDeleteContract, never>>>, "source">> = [];

  for (const source of EVENT_DELETE_SOURCES) {
    const allowedHarness = createStoreHarness();

    try {
      const seeded = allowedHarness.seed({ kind: "dungeon", status: "cancelled" });
      const ctx = buildServices({ store: allowedHarness.store, source });
      const decision = await invoke(eventDelete, { eventId: EVENT_ID, version: seeded.version }, ctx.services);
      const { source: actualSource, ...rest } = decision;

      assert.equal(actualSource, source);
      normalizedAllowed.push(rest);
      assert.equal(ctx.ownerCalls.length, 1, source);
    } finally {
      allowedHarness.db.close();
    }

    const refusedHarness = createStoreHarness();

    try {
      const seeded = refusedHarness.seed({ kind: "dungeon", status: "cancelled" });
      const ctx = buildServices({ store: refusedHarness.store, source, hasCopies: true });
      const decision = await invoke(eventDelete, { eventId: EVENT_ID, version: seeded.version }, ctx.services);
      const { source: actualSource, ...rest } = decision;

      assert.equal(actualSource, source);
      normalizedRefused.push(rest);
      assert.equal(ctx.ownerCalls.length, 0, source);
    } finally {
      refusedHarness.db.close();
    }
  }

  for (const entry of normalizedAllowed.slice(1)) assert.deepEqual(entry, normalizedAllowed[0]);

  for (const entry of normalizedRefused.slice(1)) assert.deepEqual(entry, normalizedRefused[0]);
});

test("runEventDelete separates missing bindings, membership refusals, outages, verified reuse, missing remove, and unknown commits", async t => {
  const fixture = createAdapterFixture({
    memberStatus: {
      [OTHER_ID]: 404,
      [OFFICER_ID]: 503,
    },
  });

  t.after(() => fixture.close());
  const seeded = fixture.seeded;

  assert.ok(seeded !== null);
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const organizer = actorOf(ORGANIZER_ID, false);
  const other = actorOf(OTHER_ID, false);
  const channel: EventChannel = { id: CHANNEL_ID, name: "events" };
  const stub = fixture.objects.getByName(EVENT_ID);

  const invalid = await runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: "bad-id", version: 2, source: "chat" }));

  assert.equal(invalid.kind, "invalid");
  assert.ok(invalid.error instanceof InvalidInput);
  assert.equal(fixture.discordPaths.length, 0);
  assert.equal(fixture.calendarQueries(), 0);
  assert.equal(fixture.removeCount(), 0);

  const noSecret: WithDb<EventDeleteEnv> = { ...fixture.env, FORM_SECRET: "" };
  const missingSecret = await runEffect(noSecret, runEventDelete(noSecret, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: EVENT_ID, version: seeded.version, source: "chat" }));

  assert.equal(missingSecret.kind, "unavailable_evidence");
  assert.equal(missingSecret.decision.reason, "binding");
  assert.equal(missingSecret.decision.message, "Events are not available here.");
  assert.equal("cause" in missingSecret, false);
  assert.equal(fixture.discordPaths.length, 0);

  const websiteRequest = { eventId: EVENT_ID, version: seeded.version, source: "website" as const };

  const verifiedMissingSecret = await runEffect(noSecret, runEventDelete(noSecret, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
    memberId: ORGANIZER_ID,
    verified: { actor: organizer, channel, event: seeded, stub },
    ...websiteRequest,
  }));

  assert.equal(verifiedMissingSecret.kind, "unavailable_evidence");
  assert.equal(verifiedMissingSecret.decision.reason, "binding");
  assert.equal(fixture.calendarQueries(), 0);

  const { EVENT_OBJECT: _omitted, ...withoutObjects } = fixture.env;
  const missingObjects = await runEffect(withoutObjects, runEventDelete(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: EVENT_ID, version: seeded.version, source: "chat" }));

  assert.equal(missingObjects.kind, "unavailable_evidence");
  assert.equal(missingObjects.decision.reason, "binding");
  assert.equal(fixture.discordPaths.length, 0);

  const nonMember = await runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OTHER_ID, eventId: EVENT_ID, version: seeded.version, source: "chat" }));

  assert.equal(nonMember.kind, "refused");
  assert.equal(nonMember.decision.status, 403);
  assert.equal(nonMember.decision.reason, "not_allowed");
  assert.equal(fixture.removeCount(), 0);

  const membershipOutage = await runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: seeded.version, source: "chat" }));

  assert.equal(membershipOutage.kind, "unavailable_evidence");
  assert.equal(membershipOutage.decision.reason, "membership");
  assert.equal(fixture.removeCount(), 0);

  await assert.rejects(
    runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verifiedMember: organizer,
      eventId: EVENT_ID,
      version: seeded.version,
      source: "chat",
    })),
    /Verified actor does not match memberId/u,
  );

  await assert.rejects(
    runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verified: { actor: organizer, channel, event: seeded, stub },
      ...websiteRequest,
    })),
    /Verified actor does not match memberId/u,
  );

  await assert.rejects(
    runEffect(fixture.env, runEventDelete(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verified: { actor: officer, channel: { id: OTHER_CHANNEL_ID, name: "other" }, event: seeded, stub },
      ...websiteRequest,
    })),
    /channel for a different event/u,
  );

  const pathsBeforeVerified = fixture.discordPaths.length;

  const verifiedUnauthorized = await runEffect(withoutObjects, runEventDelete(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
    memberId: OTHER_ID,
    verified: { actor: other, channel, event: seeded, stub },
    ...websiteRequest,
  }));

  assert.equal(verifiedUnauthorized.kind, "refused");
  assert.equal(verifiedUnauthorized.decision.status, 403);
  assert.equal(verifiedUnauthorized.decision.message, "Only the run organizer or a current officer can change this run.");
  assert.equal(fixture.discordPaths.length, pathsBeforeVerified);
  assert.equal(fixture.readArgs.length, 0);
  assert.equal(fixture.calendarQueries(), 0);
  assert.equal(fixture.removeCount(), 0);

  const verifiedApplied = await runEffect(withoutObjects, runEventDelete(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
    memberId: ORGANIZER_ID,
    verified: { actor: organizer, channel, event: seeded, stub },
    eventId: EVENT_ID,
    version: seeded.version,
    source: "activity",
  }));

  assert.equal(verifiedApplied.kind, "applied");
  assert.deepEqual(verifiedApplied.decision, {
    outcome: "deleted",
    eventId: EVENT_ID,
    source: "activity",
    version: seeded.version,
    removed: true,
  });
  assert.equal(verifiedApplied.event, seeded);
  assert.equal(fixture.discordPaths.length, pathsBeforeVerified);
  assert.equal(fixture.readArgs.length, 0);
  assert.equal(fixture.calendarQueries(), 1);
  assert.equal(fixture.removeCount(), 1);

  const readError = new Error("storage offline");
  const readFaultFixture = createAdapterFixture({ failRead: () => readError });

  t.after(() => readFaultFixture.close());
  const readFault = await runEffect(readFaultFixture.env, runEventDelete(readFaultFixture.env, withDiscordGlobalLimit(readFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(readFault.kind, "unavailable_evidence");
  assert.equal(readFault.decision.reason, "read");
  assert.equal(readFault.decision.message, "The event could not be read. Try again.");
  assert.equal(readFault.cause, readError);
  assert.deepEqual(readFaultFixture.readArgs, [true]);

  const channelError = new Error("discord timeout");
  const channelFaultFixture = createAdapterFixture({ failChannels: () => channelError });

  t.after(() => channelFaultFixture.close());
  const channelFault = await runEffect(channelFaultFixture.env, runEventDelete(channelFaultFixture.env, withDiscordGlobalLimit(channelFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(channelFault.kind, "unavailable_evidence");
  assert.equal(channelFault.decision.reason, "access");
  assert.equal(channelFault.decision.message, "Event access could not be checked. Try again.");
  assert.equal(channelFault.cause, channelError);

  const calendarError = new Error("d1 offline");
  const calendarFaultFixture = createAdapterFixture({ failCalendar: () => calendarError });

  t.after(() => calendarFaultFixture.close());
  const calendarFault = await runEffect(calendarFaultFixture.env, runEventDelete(calendarFaultFixture.env, withDiscordGlobalLimit(calendarFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(calendarFault.kind, "unavailable_evidence");
  assert.deepEqual(Object.keys(calendarFault).sort(), ["cause", "decision", "kind"]);
  assert.equal(calendarFault.decision.reason, "calendar");
  assert.equal(calendarFault.decision.message, "Linked calendars could not be checked. Try again.");
  assert.ok(calendarFault.cause !== undefined && !(calendarFault.cause instanceof Error) && calendarFault.cause.kind === "store");
  assert.ok(calendarFault.cause.error instanceof D1Failed);
  assert.equal(calendarFault.cause.error.operation, "event-calendar.hasCalendarCopies");
  assert.equal(calendarFault.cause.error.cause, calendarError);
  assert.equal(calendarFaultFixture.removeCount(), 0);

  const missingRemoveFixture = createAdapterFixture({ omitRemove: true });

  t.after(() => missingRemoveFixture.close());
  const missingRemove = await runEffect(missingRemoveFixture.env, runEventDelete(missingRemoveFixture.env, withDiscordGlobalLimit(missingRemoveFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(missingRemove.kind, "unavailable_evidence");
  assert.equal(missingRemove.decision.reason, "remove_unavailable");
  assert.equal(missingRemove.decision.message, "Run deletion is not available yet.");
  assert.equal("cause" in missingRemove, false);

  const calendarBeforeMissingRemove = createAdapterFixture({ calendarCopy: true, omitRemove: true });

  t.after(() => calendarBeforeMissingRemove.close());
  const blockedCalendar = await runEffect(calendarBeforeMissingRemove.env, runEventDelete(calendarBeforeMissingRemove.env, withDiscordGlobalLimit(calendarBeforeMissingRemove.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(blockedCalendar.kind, "refused");
  assert.equal(blockedCalendar.decision.status, 409);
  assert.equal(blockedCalendar.decision.message, "Remove this run from linked calendars before deletion.");

  const commitError = new Error("rpc dropped");

  const lostFixture = createAdapterFixture({
    failRemove: (count, store) => {
      if (count !== 1) return undefined;
      assert.deepEqual(store.beginRemoval(2), { pending: true });

      return commitError;
    },
  });

  t.after(() => lostFixture.close());
  const unknownCommit = await runEffect(lostFixture.env, runEventDelete(lostFixture.env, withDiscordGlobalLimit(lostFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(unknownCommit.kind, "unknown_commit");
  assert.equal(unknownCommit.decision.message, "The deletion could not be confirmed.");
  assert.equal(unknownCommit.cause, commitError);
  assert.equal(lostFixture.harness.store.deletion(), "pending");

  const recovered = await runEffect(lostFixture.env, runEventDelete(lostFixture.env, withDiscordGlobalLimit(lostFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(recovered.kind, "applied");
  assert.deepEqual(lostFixture.readArgs, [true, true]);
  assert.equal(lostFixture.harness.store.deletion(), "complete");

  const afterComplete = await runEffect(lostFixture.env, runEventDelete(lostFixture.env, withDiscordGlobalLimit(lostFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(afterComplete.kind, "refused");
  assert.equal(afterComplete.decision.status, 404);
  assert.equal(afterComplete.decision.reason, "not_found");
  assert.equal(afterComplete.decision.message, "Event not found.");

  const leaseError = new LeaseLost("The lease of the run was taken.");

  for (const config of [{ failRead: () => leaseError }, { failChannels: () => leaseError }, { failCalendar: () => leaseError }, { failRemove: () => leaseError }]) {
    const leaseFixture = createAdapterFixture(config);

    t.after(() => leaseFixture.close());
    await assert.rejects(
      runEffect(leaseFixture.env, runEventDelete(leaseFixture.env, withDiscordGlobalLimit(leaseFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" })),
      error => error === leaseError,
    );
  }
});

test("runEventDelete preserves managedRun channel permissions and matches deleteGuildRun and HTTP DELETE", async t => {
  const organizer = actorOf(ORGANIZER_ID, false);
  const other = actorOf(OTHER_ID, false);
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const owner = actorOf(OWNER_ID, true, [OFFICER_ROLE_ID], true);

  const botNoPostUnposted = createAdapterFixture({ botCanPost: false, cardPosted: false });

  t.after(() => botNoPostUnposted.close());
  const allowedUnposted = await runEffect(botNoPostUnposted.env, runEventDelete(botNoPostUnposted.env, withDiscordGlobalLimit(botNoPostUnposted.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(allowedUnposted.kind, "applied");

  const botNoPostPosted = createAdapterFixture({ botCanPost: false, cardPosted: true });

  t.after(() => botNoPostPosted.close());
  const deniedPosted = await runEffect(botNoPostPosted.env, runEventDelete(botNoPostPosted.env, withDiscordGlobalLimit(botNoPostPosted.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: organizer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(deniedPosted.kind, "refused");
  assert.equal(deniedPosted.decision.status, 403);
  assert.equal(deniedPosted.decision.message, "You cannot manage this event channel.");

  const officerNoManage = createAdapterFixture({ memberCanManageChannel: false });

  t.after(() => officerNoManage.close());
  const deniedOfficer = await runEffect(officerNoManage.env, runEventDelete(officerNoManage.env, withDiscordGlobalLimit(officerNoManage.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: officer, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(deniedOfficer.kind, "refused");
  assert.equal(deniedOfficer.decision.status, 403);
  const allowedOwner = await runEffect(officerNoManage.env, runEventDelete(officerNoManage.env, withDiscordGlobalLimit(officerNoManage.transport, createDiscordGlobalLimit()), { memberId: OWNER_ID, verifiedMember: owner, eventId: EVENT_ID, version: 2, source: "chat" }));

  assert.equal(allowedOwner.kind, "applied");

  const parityCases: readonly { readonly label: string; readonly status: number; readonly config: AdapterFixtureOptions; readonly actor: EventActor; readonly version: number }[] = [
    { status: 200, label: "organizer deletes cancelled dungeon", config: { seed: { kind: "dungeon", status: "cancelled" } }, actor: organizer, version: 2 },
    { status: 200, label: "organizer deletes cancelled battleground", config: { seed: { kind: "battleground", status: "cancelled" } }, actor: organizer, version: 2 },
    { status: 200, label: "organizer deletes cancelled unofficial raid", config: { seed: { kind: "unofficial_raid", status: "cancelled" } }, actor: organizer, version: 2 },
    { status: 200, label: "officer deletes cancelled official raid", config: { seed: { kind: "raid", status: "cancelled" } }, actor: officer, version: 2 },
    { status: 403, label: "other member denied", config: { seed: { kind: "dungeon", status: "cancelled" } }, actor: other, version: 2 },
    { status: 404, label: "non-officer cannot see held official raid", config: { seed: { kind: "raid", status: "cancelled", creatorId: ORGANIZER_ID } }, actor: organizer, version: 2 },
    { status: 403, label: "non-officer denied official raid", config: { cardPosted: true, seed: { kind: "raid", status: "cancelled", creatorId: ORGANIZER_ID } }, actor: organizer, version: 2 },
    { status: 403, label: "non-officer denied general event", config: { seed: { kind: "general", status: "cancelled" } }, actor: organizer, version: 2 },
    { status: 409, label: "officer denied cancelled general event", config: { seed: { kind: "general", status: "cancelled" } }, actor: officer, version: 2 },
    { status: 409, label: "published dungeon refused", config: { seed: { kind: "dungeon", status: "published" } }, actor: organizer, version: 1 },
    { status: 409, label: "stale version refused", config: { seed: { kind: "dungeon", status: "cancelled" } }, actor: organizer, version: 1 },
    { status: 409, label: "calendar copy refused", config: { seed: { kind: "dungeon", status: "cancelled" }, calendarCopy: true }, actor: organizer, version: 2 },
    { status: 503, label: "missing remove returns 503", config: { seed: { kind: "dungeon", status: "cancelled" }, omitRemove: true }, actor: organizer, version: 2 },
    { status: 404, label: "hidden channel returns 404", config: { seed: { kind: "dungeon", status: "cancelled" }, channelVisible: false }, actor: organizer, version: 2 },
    { status: 404, label: "missing event returns 404", config: { seed: null }, actor: organizer, version: 2 },
  ];

  for (const entry of parityCases) {
    const fixture = createAdapterFixture(entry.config);

    try {
      const result = await runEffect(fixture.env, deleteGuildRun(fixture.env, fixture.objects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), entry.actor, EVENT_ID, entry.version));

      assert.equal("error" in result ? result.status : 200, entry.status, entry.label);
      assert.deepEqual(fixture.readArgs, [true], entry.label);
      assert.deepEqual(fixture.removeArgs, entry.status === 200 ? [entry.version] : [], entry.label);
      assert.equal(fixture.harness.store.deletion(), entry.status === 200 ? "complete" : null, entry.label);
    } finally {
      fixture.close();
    }
  }

  for (const surface of ["website", "activity"] as const) {
    const httpFixture = createAdapterFixture({ seed: { kind: "dungeon", status: "cancelled" } });
    const actionFixture = createAdapterFixture({ seed: { kind: "dungeon", status: "cancelled" } });

    t.after(() => {
      httpFixture.close();
      actionFixture.close();
    });

    const response = await runEffect(httpFixture.env, handleEventApi(
      new Request(`https://tiger.test/events/api/events/${EVENT_ID}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "checked" },
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      httpFixture.env,
      withDiscordGlobalLimit(httpFixture.transport, createDiscordGlobalLimit()),
      T1,
      { actor: organizer, csrfToken: "checked", surface },
    ));

    const action = await runEffect(actionFixture.env, runEventDelete(actionFixture.env, withDiscordGlobalLimit(actionFixture.transport, createDiscordGlobalLimit()), {
      memberId: organizer.memberId,
      verified: {
        actor: organizer,
        channel: { id: CHANNEL_ID, name: "events" },
        event: actionFixture.seeded ?? assert.fail("seeded event required"),
        stub: actionFixture.objects.getByName(EVENT_ID),
      },
      eventId: EVENT_ID,
      version: 2,
      source: surface,
    }));

    assert.equal(response.status, 200, surface);
    assert.deepEqual(Schema.decodeUnknownSync(removedPayloadSchema, strictFields)(await response.json()), { removed: true }, surface);
    assert.equal(action.kind, "applied", surface);
    assert.equal(action.decision.removed, true, surface);

    const pendingFixture = createAdapterFixture({ seed: { kind: "dungeon", status: "cancelled" }, calendarCopy: true });

    t.after(() => pendingFixture.close());

    const httpBlocked = await runEffect(pendingFixture.env, handleEventApi(
      new Request(`https://tiger.test/events/api/events/${EVENT_ID}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "checked" },
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      pendingFixture.env,
      withDiscordGlobalLimit(pendingFixture.transport, createDiscordGlobalLimit()),
      T1,
      { actor: organizer, csrfToken: "checked", surface },
    ));

    assert.equal(httpBlocked.status, 409, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await httpBlocked.json()), { error: "Remove this run from linked calendars before deletion." }, surface);
  }
});

test("HTTP deletion distinguishes missing evidence from a lost removal reply and resumes pending cleanup", async t => {
  for (const surface of ["website", "activity"] as const) {
    const fixture = createAdapterFixture({
      failRemove: (count, store) => {
        if (count !== 1) return undefined;
        assert.deepEqual(store.beginRemoval(2), { pending: true });

        return new Error("Lost removal reply");
      },
    });

    t.after(() => fixture.close());

    const remove = (env = fixture.env) => runEffect(env, handleEventApi(
      new Request(`https://tiger.test/events/api/events/${EVENT_ID}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expectedVersion: 2 }),
      }),
      env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), T1,
      { actor: actorOf(ORGANIZER_ID, false), csrfToken: "checked", surface },
    ));

    const unavailable = await remove({ ...fixture.env, FORM_SECRET: "" });

    assert.equal(unavailable.status, 503);
    assert.deepEqual(fixture.removeArgs, []);
    const lost = await remove();

    assert.equal(lost.status, 503);
    assert.deepEqual(await lost.json(), { error: "The deletion could not be confirmed." });
    assert.equal(fixture.harness.store.deletion(), "pending");
    const retry = await remove();

    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { removed: true });
    assert.equal(fixture.harness.store.deletion(), "complete");
    assert.deepEqual(fixture.removeArgs, [2, 2]);
  }
});

test("chat does not claim nothing changed after a lost deletion reply", async t => {
  const fault = new Error("Lost deletion reply");

  const fixture = createAdapterFixture({
    failRemove: (count, store) => {
      if (count !== 1) return undefined;
      assert.deepEqual(store.beginRemoval(2), { pending: true });

      return fault;
    },
  });

  t.after(() => fixture.close());

  const tool = (effectTools(fixture.env, eventTools(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { requester: ORGANIZER_ID, now: T1, requestId: "delete-retry" })))
    .find(item => item.definition.function.name === "delete_run") ?? assert.fail("missing delete_run");

  const remove = () => runPure(tool.run(JSON.stringify({ eventId: EVENT_ID, version: 2, confirm: true })));

  await assert.rejects(remove, fault);
  assert.equal(fixture.harness.store.deletion(), "pending");
  const reply = Schema.decodeUnknownSync(Schema.Struct({ outcome: Schema.Literal("deleted") }))(JSON.parse(await remove()));

  assert.equal(reply.outcome, "deleted");
  assert.equal(fixture.harness.store.deletion(), "complete");
  assert.deepEqual(fixture.readArgs, [true, true]);
});
