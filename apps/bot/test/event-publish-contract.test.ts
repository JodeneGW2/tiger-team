import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "@tiger/core/schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  EVENT_PUBLISH_SOURCES,
  EventPublishAccess,
  EventPublishCommitUnknown,
  EventPublishDenied,
  EventPublishEvidenceUnavailable,
  EventPublishOwner,
  EventPublishRequest,
  eventPublish,
  eventPublishContract,
  type AuthorizedEventPublish,
  type EventPublishAccessRequest,
  type EventPublishApplyRequest,
  type EventPublishChannel,
  type EventPublishOwnerResult,
  type EventPublishSource,
} from "../src/capabilities/event-publish.ts";
import type { EventActor, EventChannel } from "../src/events-access.ts";
import { eventHeld, decodeEventInputStripped, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { runEventPublish, type EventPublishEnv } from "../src/events-publish-action.ts";
import { RAID_OFFICER_ONLY } from "../src/events-runs.ts";
import type { EventStore } from "../src/events-store.ts";
import { handleEventApi, publishGuildRun, type EventAppEnv } from "../src/events.ts";
import { openEventStore, type SeedOptions } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, invokeCapability as invoke, projectCapability as projection, runCapability as run } from "./run-effect.ts";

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

const FUTURE_POST = "2026-12-17T12:00:00.000Z";

const AFTER_END = "2026-12-17T22:01:00.000Z";

const VIEW_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const FULL_PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const errorPayloadSchema = Schema.Struct({ error: Schema.String });

const eventPayloadSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.Literals(["draft", "published", "cancelled"]),
  version: positiveInt,
  publishAt: Schema.NullOr(Schema.String),
  cardPosted: Schema.optional(Schema.Boolean),
  cardUnconfirmed: Schema.optional(Schema.Boolean),
});

function actorOf(memberId: string, canManage = false, roles: readonly string[] = [], isOwner = false): EventActor {
  return { memberId, displayName: `Member ${memberId.slice(-1)}`, roles, canManage, isOwner };
}

function createStoreHarness() {
  return openEventStore({
    kind: "general",
    status: "draft",
    creator: () => OFFICER_ID,
  });
}

interface ServiceOptions {
  readonly store: EventStore;
  readonly source?: EventPublishSource | undefined;
  readonly now?: string | undefined;
  readonly actor?: EventActor | undefined;
  readonly channel?: EventPublishChannel | undefined;
  readonly authorize?: ((request: EventPublishAccessRequest) => Effect.Effect<AuthorizedEventPublish, EventPublishDenied | EventPublishEvidenceUnavailable>) | undefined;
  readonly publish?: ((request: EventPublishApplyRequest) => Effect.Effect<EventPublishOwnerResult, EventPublishCommitUnknown>) | undefined;
}

function buildServices(options: ServiceOptions) {
  const source = options.source ?? "chat";
  const now = options.now ?? T1;
  const actor = options.actor ?? actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const channel = options.channel ?? { id: CHANNEL_ID };
  const authCalls: EventPublishAccessRequest[] = [];
  const ownerCalls: EventPublishApplyRequest[] = [];

  const services = Context.make(EventPublishRequest, { source }).pipe(
    Context.add(RequestTime, { now }),
    Context.add(EventPublishAccess, {
      authorize: request => {
        authCalls.push(request);

        if (options.authorize !== undefined) return options.authorize(request);
        const snapshot = options.store.read();

        if (snapshot === null) {
          return Effect.fail(new EventPublishDenied({ status: 404, reason: "not_found", message: "Event not found." }));
        }

        return Effect.succeed({ actor, channel, event: snapshot });
      },
    }),
    Context.add(EventPublishOwner, {
      publish: request => {
        ownerCalls.push(request);

        if (options.publish !== undefined) return options.publish(request);

        return Effect.succeed(options.store.transition("published", request.now, request.expectedVersion));
      },
    }),
  );

  return { services, authCalls, ownerCalls };
}

interface AdapterFixtureOptions {
  readonly seed?: SeedOptions | undefined;
  readonly cardPosted?: boolean | undefined;
  readonly cardUnconfirmed?: boolean | undefined;
  readonly channelVisible?: boolean | undefined;
  readonly botCanPost?: boolean | undefined;
  readonly memberCanManageChannel?: boolean | undefined;
  readonly memberStatus?: Record<string, 200 | 404 | 503> | undefined;
  readonly failRead?: (() => Error) | undefined;
  readonly failChannels?: (() => Error) | undefined;
  readonly failTransition?: ((count: number, store: EventStore) => Error | undefined) | undefined;
  readonly beforeTransition?: ((count: number, store: EventStore) => void) | undefined;
}

function bumpVersion(store: EventStore): void {
  const current = store.read();

  assert.ok(current !== null, "event must exist before concurrent bump");
  const updated = store.edit(decodeEventInputStripped({ ...current, title: `${current.title} updated` }), current.version, T1);

  assert.ok("event" in updated, "concurrent edit must succeed");
}

function postPublish(fixture: ReturnType<typeof createAdapterFixture>, actor: EventActor, surface: "website" | "activity") {
  return runEffect(fixture.env, handleEventApi(
    new Request(`https://tiger.test/events/api/events/${EVENT_ID}/publish`, { method: "POST", body: "{}" }),
    fixture.env,
    withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()),
    T1,
    { actor, csrfToken: "checked", surface },
  ));
}

function createAdapterFixture(options: AdapterFixtureOptions = {}) {
  const harness = createStoreHarness();
  const { d1, database } = openMigratedDatabase();
  const seeded = harness.seed(options.seed);
  const discordPaths: string[] = [];
  const transitionArgs: Array<{ readonly status: "published" | "cancelled"; readonly now: string; readonly expectedVersion: number | undefined }> = [];
  let readCount = 0;
  let transitionCount = 0;
  let botCanPost = options.botCanPost ?? true;
  let cardPosted = options.cardPosted ?? false;
  let cardUnconfirmed = options.cardUnconfirmed ?? false;

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Owner', 'gm', '[]', ?)").run(OWNER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other', 'raider', '[]', ?)").run(OTHER_ID, T0);

  const unused = async (): Promise<never> => {
    throw new Error("Unexpected event stub call during publication.");
  };

  const withCardFlags = (snapshot: GuildEvent): GuildEvent => {
    const posted = cardPosted ? { ...snapshot, cardPosted: true } : snapshot;

    return cardUnconfirmed ? { ...posted, cardUnconfirmed: true } : posted;
  };

  const stubFor = (name: string): EventObjectStub => ({
    create: unused,
    signup: unused,
    edit: unused,
    wake: unused,
    read: async () => {
      readCount += 1;

      if (options.failRead !== undefined) throw options.failRead();

      if (name !== seeded.id) return null;
      const snapshot = harness.store.read();

      return snapshot === null ? null : withCardFlags(snapshot);
    },
    transition: async (status, at, expectedVersion) => {
      transitionCount += 1;
      transitionArgs.push({ status, now: at, expectedVersion });
      options.beforeTransition?.(transitionCount, harness.store);

      const injected = options.failTransition?.(transitionCount, harness.store);

      if (injected !== undefined) throw injected;

      const changed = harness.store.transition(status, at, expectedVersion);

      return "event" in changed ? { event: withCardFlags(changed.event) } : changed;
    },
  });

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
    DB: d1,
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
    discordPaths,
    transitionArgs,
    setBotCanPost: (value: boolean) => { botCanPost = value; },
    setCardFlags: (posted: boolean) => {
      cardPosted = posted;
      cardUnconfirmed = false;
    },
    readCount: () => readCount,
    transitionCount: () => transitionCount,
    close: () => {
      harness.db.close();
      database.close();
    },
  };
}

test("event-publish capability stays independent of bot adapters and runtime bindings", () => {
  const source = readFileSync(new URL("../src/capabilities/event-publish.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0, "capability module must declare imports");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `capability must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:"), `capability must stay runtime-independent: ${specifier}`);
  }

  assert.equal(eventPublishContract.name, "event_publish");
  assert.deepEqual(EVENT_PUBLISH_SOURCES, ["chat", "website", "activity"]);
  assert.deepEqual(eventPublishContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });
});

test("eventPublish rejects invalid input and excess fields before calling authorize or owner", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seed();

  const invalidInputs: readonly Schema.Json[] = [
    {},
    { eventId: EVENT_ID },
    { version: 1 },
    { eventId: "not-hex", version: 1 },
    { eventId: EVENT_ID.toUpperCase(), version: 1 },
    { eventId: EVENT_ID, version: 0 },
    { eventId: EVENT_ID, version: -1 },
    { eventId: EVENT_ID, version: 1.5 },
    { eventId: EVENT_ID, version: "1" },
    { eventId: EVENT_ID, version: 1, extra: true },
    { eventId: EVENT_ID, version: 1, memberId: OFFICER_ID },
    { eventId: EVENT_ID, version: 1, source: "website" },
    { eventId: EVENT_ID, version: 1, now: T0 },
    { eventId: EVENT_ID, version: 1, canManage: true },
    { eventId: EVENT_ID, version: 1, channelId: CHANNEL_ID },
    { eventId: EVENT_ID, version: 1, publishAt: null },
    { eventId: EVENT_ID, version: 1, cardPosted: true },
  ];

  for (const payload of invalidInputs) {
    const ctx = buildServices({ store: harness.store });
    const result = await run(eventPublish, payload, ctx.services);

    assert.ok(Result.isFailure(result), `expected invalid input failure for ${JSON.stringify(payload)}`);
    assert.ok(result.failure instanceof InvalidInput);
    assert.equal(ctx.authCalls.length, 0);
    assert.equal(ctx.ownerCalls.length, 0);
  }
});

test("eventPublish enforces officer-only access, denied refusals, and unavailable evidence with zero owner writes", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seed({ status: "published" });

  const nonOfficer = buildServices({
    store: harness.store,
    actor: actorOf(ORGANIZER_ID, false),
  });

  const nonOfficerResult = await run(eventPublish, { eventId: EVENT_ID, version: 1 }, nonOfficer.services);

  assert.ok(Result.isFailure(nonOfficerResult));
  assert.ok(!(nonOfficerResult.failure instanceof InvalidInput));
  assert.deepEqual(nonOfficerResult.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "not_allowed",
    status: 403,
    message: "Only a current officer can publish an event.",
  });
  assert.equal(nonOfficer.ownerCalls.length, 0);

  const draftHarness = createStoreHarness();

  t.after(() => draftHarness.db.close());
  draftHarness.seed({ status: "draft" });

  const denied = buildServices({
    store: draftHarness.store,
    authorize: () => Effect.fail(new EventPublishDenied({ status: 403, reason: "not_allowed", message: "You cannot manage this event channel." })),
  });

  const deniedResult = await run(eventPublish, { eventId: EVENT_ID, version: 1 }, denied.services);

  assert.ok(Result.isFailure(deniedResult));
  assert.ok(!(deniedResult.failure instanceof InvalidInput));
  assert.deepEqual(deniedResult.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "not_allowed",
    status: 403,
    message: "You cannot manage this event channel.",
  });
  assert.equal(denied.ownerCalls.length, 0);

  const unavailable = buildServices({
    store: draftHarness.store,
    authorize: () => Effect.fail(new EventPublishEvidenceUnavailable({ reason: "access", message: "Event access could not be checked. Try again." })),
  });

  const unavailableResult = await run(eventPublish, { eventId: EVENT_ID, version: 1 }, unavailable.services);

  assert.ok(Result.isFailure(unavailableResult));
  assert.ok(!(unavailableResult.failure instanceof InvalidInput));
  assert.deepEqual(unavailableResult.failure, {
    outcome: "unavailable_evidence",
    eventId: EVENT_ID,
    source: "chat",
    message: "Event access could not be checked. Try again.",
  });
  assert.equal(unavailable.ownerCalls.length, 0);
  assert.equal(draftHarness.current().status, "draft");
});

test("eventPublish enforces expected version on drafts and returns unchanged on published repeats", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  const created = harness.seed({ status: "draft" });
  const project = projection(eventPublish);

  const stale = buildServices({ store: harness.store });
  const staleResult = await project({ eventId: EVENT_ID, version: created.version + 1 }, stale.services);

  assert.ok(Result.isSuccess(staleResult));
  assert.deepEqual(staleResult.success.json, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "stale",
    status: 409,
    message: "This event changed. Reload it before saving.",
  });
  assert.equal(stale.ownerCalls.length, 0);

  const applied = buildServices({ store: harness.store, now: T1 });
  const appliedResult = await project({ eventId: EVENT_ID, version: created.version }, applied.services);

  assert.ok(Result.isSuccess(appliedResult));
  assert.deepEqual(appliedResult.success.json, {
    outcome: "published",
    eventId: EVENT_ID,
    source: "chat",
    version: created.version + 1,
    status: "published",
  });
  assert.deepEqual(applied.ownerCalls, [{ eventId: EVENT_ID, expectedVersion: created.version, now: T1 }]);
  assert.equal(harness.current().status, "published");

  const repeatStale = buildServices({ store: harness.store, now: T1 });
  const repeatResult = await project({ eventId: EVENT_ID, version: created.version }, repeatStale.services);

  assert.ok(Result.isSuccess(repeatResult));
  assert.deepEqual(repeatResult.success.json, {
    outcome: "unchanged",
    eventId: EVENT_ID,
    source: "chat",
    version: created.version + 1,
    status: "published",
  });
  assert.equal(repeatStale.ownerCalls.length, 0);
});

test("eventPublish preserves held and posted states and propagates owner races, conflicts, gone, and unknown commit", async t => {
  const scheduledDraft = createStoreHarness();

  t.after(() => scheduledDraft.db.close());
  scheduledDraft.seed({ kind: "general", status: "draft", publishAt: FUTURE_POST });
  const scheduledDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({ store: scheduledDraft.store, now: T1 }).services);

  assert.deepEqual(scheduledDecision, { outcome: "published", eventId: EVENT_ID, source: "chat", version: 2, status: "published" });
  const afterScheduled = scheduledDraft.current();

  assert.equal(afterScheduled.publishAt, FUTURE_POST);
  assert.equal(afterScheduled.cardPosted, false);
  assert.equal(eventHeld(afterScheduled), true);

  const heldRepeat = buildServices({ store: scheduledDraft.store, now: T1 });
  const heldRepeatDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, heldRepeat.services);

  assert.deepEqual(heldRepeatDecision, { outcome: "unchanged", eventId: EVENT_ID, source: "chat", version: 2, status: "published" });
  assert.equal(heldRepeat.ownerCalls.length, 0);
  assert.equal(scheduledDraft.current().publishAt, FUTURE_POST);

  const raceHarness = createStoreHarness();

  t.after(() => raceHarness.db.close());
  raceHarness.seed({ status: "draft" });

  const raceDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: raceHarness.store,
    publish: request => {
      raceHarness.store.moveChannel(OTHER_CHANNEL_ID, T1);

      return Effect.succeed(raceHarness.store.transition("published", request.now, request.expectedVersion));
    },
  }).services);

  assert.deepEqual(raceDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "stale",
    status: 409,
    message: "This event changed. Reload it before saving.",
  });
  assert.equal(raceHarness.current().status, "draft");

  const concurrentPublishHarness = createStoreHarness();

  t.after(() => concurrentPublishHarness.db.close());
  concurrentPublishHarness.seed({ status: "draft" });

  const concurrentPublish = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: concurrentPublishHarness.store,
    publish: request => {
      concurrentPublishHarness.store.transition("published", T1, 1);

      return Effect.succeed(concurrentPublishHarness.store.transition("published", request.now, request.expectedVersion));
    },
  }).services);

  assert.deepEqual(concurrentPublish, {
    outcome: "published",
    eventId: EVENT_ID,
    source: "chat",
    version: 2,
    status: "published",
  });

  const cancelledHarness = createStoreHarness();

  t.after(() => cancelledHarness.db.close());
  cancelledHarness.seed({ status: "draft" });
  cancelledHarness.store.transition("cancelled", T1, 1);
  const cancelledDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 2 }, buildServices({ store: cancelledHarness.store, now: T1 }).services);

  assert.deepEqual(cancelledDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "conflict",
    status: 409,
    message: "This event cannot be changed.",
  });
  assert.equal(cancelledHarness.current().status, "cancelled");

  const endedHarness = createStoreHarness();

  t.after(() => endedHarness.db.close());
  endedHarness.seed({ status: "draft" });
  const endedDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({ store: endedHarness.store, now: AFTER_END }).services);

  assert.deepEqual(endedDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "conflict",
    status: 409,
    message: "This event cannot be changed.",
  });
  assert.equal(endedHarness.current().status, "draft");

  const goneHarness = createStoreHarness();

  t.after(() => goneHarness.db.close());
  goneHarness.seed({ kind: "dungeon", status: "published", creatorId: ORGANIZER_ID });
  goneHarness.store.transition("cancelled", T1, 1);
  const cancelledSnapshot = goneHarness.current();
  goneHarness.store.beginRemoval(2);

  const goneDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 2 }, buildServices({
    store: goneHarness.store,
    authorize: () => Effect.succeed({ actor: actorOf(OFFICER_ID, true), channel: { id: CHANNEL_ID }, event: cancelledSnapshot }),
  }).services);

  assert.deepEqual(goneDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "gone",
    status: 410,
    message: "This run was deleted or is being deleted.",
  });

  const unknownDecision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: endedHarness.store,
    publish: () => Effect.fail(new EventPublishCommitUnknown({ message: "The publication could not be confirmed." })),
  }).services);

  assert.deepEqual(unknownDecision, {
    outcome: "unknown_commit",
    eventId: EVENT_ID,
    source: "chat",
    message: "The publication could not be confirmed.",
  });
});

test("eventPublish dies on broken adapter or owner invariants", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  const created = harness.seed({ status: "draft" });
  const officer = actorOf(OFFICER_ID, true);

  await assert.rejects(
    run(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: actorOf("   ", true), channel: { id: CHANNEL_ID }, event: created }),
    }).services),
    /empty memberId/u,
  );

  await assert.rejects(
    run(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: officer, channel: { id: CHANNEL_ID }, event: { ...created, id: OTHER_EVENT_ID } }),
    }).services),
    /snapshot for a different event/u,
  );

  await assert.rejects(
    run(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: officer, channel: { id: OTHER_CHANNEL_ID }, event: created }),
    }).services),
    /channel for a different event/u,
  );

  await assert.rejects(
    run(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      publish: () => Effect.succeed({ event: { id: OTHER_EVENT_ID, version: 2, status: "published", channelId: CHANNEL_ID } }),
    }).services),
    /decision for a different event/u,
  );

  await assert.rejects(
    run(eventPublish, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      publish: () => Effect.succeed({ event: { id: EVENT_ID, version: 2, status: "draft", channelId: CHANNEL_ID } }),
    }).services),
    /non-published event/u,
  );
});

test("eventPublish produces identical normalized decisions across declared sources", async () => {
  const outcomes: Array<Omit<Awaited<ReturnType<typeof invoke<typeof eventPublishContract, never>>>, "source">> = [];

  for (const source of EVENT_PUBLISH_SOURCES) {
    const harness = createStoreHarness();

    try {
      harness.seed({ status: "draft" });
      const ctx = buildServices({ store: harness.store, source });
      const decision = await invoke(eventPublish, { eventId: EVENT_ID, version: 1 }, ctx.services);
      const { source: actualSource, ...rest } = decision;

      assert.equal(actualSource, source);
      outcomes.push(rest);
      assert.equal(ctx.ownerCalls.length, 1, source);
    } finally {
      harness.db.close();
    }
  }

  for (const outcome of outcomes.slice(1)) assert.deepEqual(outcome, outcomes[0]);
});

test("runEventPublish separates missing bindings, membership refusals, outages, read/access faults, verified reuse, and unknown commits", async t => {
  const fixture = createAdapterFixture({
    memberStatus: {
      [OTHER_ID]: 404,
      [OFFICER_ID]: 503,
    },
  });

  t.after(() => fixture.close());

  const noSecret: WithDb<EventPublishEnv> = { ...fixture.env, FORM_SECRET: "" };
  const missingSecret = await runEffect(noSecret, runEventPublish(noSecret, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(missingSecret.kind, "unavailable_evidence");
  assert.equal(missingSecret.decision.message, "Events are not available here.");
  assert.equal(fixture.discordPaths.length, 0);

  const { EVENT_OBJECT: _omitted, ...withoutObjects } = fixture.env;
  const missingObjects = await runEffect(withoutObjects, runEventPublish(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(missingObjects.kind, "unavailable_evidence");
  assert.equal(fixture.discordPaths.length, 0);

  const nonMember = await runEffect(fixture.env, runEventPublish(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OTHER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(nonMember.kind, "refused");
  assert.equal(nonMember.decision.status, 403);
  assert.equal(nonMember.decision.reason, "not_allowed");
  assert.equal(fixture.transitionCount(), 0);

  const outage = await runEffect(fixture.env, runEventPublish(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(outage.kind, "unavailable_evidence");
  assert.equal(fixture.transitionCount(), 0);

  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const organizer = actorOf(ORGANIZER_ID, false);
  const channel: EventChannel = { id: CHANNEL_ID, name: "events" };
  const stub = fixture.objects.getByName(EVENT_ID);
  const snapshot = fixture.harness.current();

  await assert.rejects(
    runEffect(fixture.env, runEventPublish(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verifiedMember: organizer,
      eventId: EVENT_ID,
      version: 1,
      source: "chat",
      now: T1,
    })),
    /Verified actor does not match memberId/u,
  );

  await assert.rejects(
    runEffect(fixture.env, runEventPublish(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verified: { actor: organizer, channel, event: snapshot, stub },
      eventId: EVENT_ID,
      version: 1,
      source: "website",
      now: T1,
    })),
    /Verified actor does not match memberId/u,
  );

  await assert.rejects(
    runEffect(fixture.env, runEventPublish(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verified: { actor: officer, channel: { id: OTHER_CHANNEL_ID, name: "other" }, event: snapshot, stub },
      eventId: EVENT_ID,
      version: 1,
      source: "website",
      now: T1,
    })),
    /channel for a different event/u,
  );

  const verifiedNonOfficer = await runEffect(withoutObjects, runEventPublish(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
    memberId: ORGANIZER_ID,
    verified: { actor: organizer, channel, event: snapshot, stub },
    eventId: EVENT_ID,
    version: 1,
    source: "website",
    now: T1,
  }));

  assert.equal(verifiedNonOfficer.kind, "refused");
  assert.equal(verifiedNonOfficer.decision.status, 403);
  assert.equal(fixture.transitionCount(), 0);

  const pathsBeforeVerified = fixture.discordPaths.length;

  const verifiedApplied = await runEffect(withoutObjects, runEventPublish(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER_ID,
    verified: { actor: officer, channel, event: snapshot, stub },
    eventId: EVENT_ID,
    version: 1,
    source: "activity",
    now: T1,
  }));

  assert.equal(verifiedApplied.kind, "applied");
  assert.equal(verifiedApplied.decision.outcome, "published");
  assert.equal(verifiedApplied.decision.source, "activity");
  assert.equal(fixture.discordPaths.length, pathsBeforeVerified, "verified reuse must not re-query Discord");
  assert.equal(fixture.readCount(), 0, "verified reuse must not re-read the event object");
  assert.equal(fixture.transitionCount(), 1);

  const readError = new Error("storage offline");
  const readFaultFixture = createAdapterFixture({ failRead: () => readError });

  t.after(() => readFaultFixture.close());
  const readFault = await runEffect(readFaultFixture.env, runEventPublish(readFaultFixture.env, withDiscordGlobalLimit(readFaultFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: officer, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(readFault.kind, "unavailable_evidence");
  assert.equal(readFault.decision.message, "The event could not be read. Try again.");
  assert.equal(readFault.cause, readError);

  const channelError = new Error("discord timeout");
  const channelFaultFixture = createAdapterFixture({ failChannels: () => channelError });

  t.after(() => channelFaultFixture.close());
  const channelFault = await runEffect(channelFaultFixture.env, runEventPublish(channelFaultFixture.env, withDiscordGlobalLimit(channelFaultFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: officer, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(channelFault.kind, "unavailable_evidence");
  assert.equal(channelFault.decision.message, "Event access could not be checked. Try again.");
  assert.equal(channelFault.cause, channelError);

  const commitError = new Error("rpc dropped");
  const commitFaultFixture = createAdapterFixture({ failTransition: () => commitError });

  t.after(() => commitFaultFixture.close());
  const commitFault = await runEffect(commitFaultFixture.env, runEventPublish(commitFaultFixture.env, withDiscordGlobalLimit(commitFaultFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: officer, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }));

  assert.equal(commitFault.kind, "unknown_commit");
  assert.equal(commitFault.decision.message, "The publication could not be confirmed.");
  assert.equal(commitFault.cause, commitError);

  const leaseError = new LeaseLost("The lease of the run was taken.");

  for (const config of [{ failRead: () => leaseError }, { failChannels: () => leaseError }, { failTransition: () => leaseError }]) {
    const leaseFixture = createAdapterFixture(config);

    t.after(() => leaseFixture.close());
    await assert.rejects(
      runEffect(leaseFixture.env, runEventPublish(leaseFixture.env, withDiscordGlobalLimit(leaseFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: officer, eventId: EVENT_ID, version: 1, source: "chat", now: T1 })),
      error => error === leaseError,
    );
  }
});

test("publishGuildRun enforces officer-only, visibility, channel send permissions, version guard, and retry semantics", async t => {
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const owner = actorOf(OWNER_ID, true, [OFFICER_ROLE_ID], true);
  const organizer = actorOf(ORGANIZER_ID, false);
  const other = actorOf(OTHER_ID, false);

  const draftFixture = createAdapterFixture({ seed: { kind: "general", status: "draft", publishAt: FUTURE_POST } });

  t.after(() => draftFixture.close());
  assert.deepEqual(
    await runEffect(draftFixture.env, publishGuildRun(draftFixture.env, draftFixture.objects, withDiscordGlobalLimit(draftFixture.transport, createDiscordGlobalLimit()), organizer, EVENT_ID, 1, T1)),
    { error: "Event not found.", status: 404 },
  );

  const heldFixture = createAdapterFixture({ seed: { kind: "general", status: "published", publishAt: FUTURE_POST }, cardPosted: false });

  t.after(() => heldFixture.close());
  assert.deepEqual(
    await runEffect(heldFixture.env, publishGuildRun(heldFixture.env, heldFixture.objects, withDiscordGlobalLimit(heldFixture.transport, createDiscordGlobalLimit()), organizer, EVENT_ID, 1, T1)),
    { error: "Event not found.", status: 404 },
  );
  const heldOfficer = await runEffect(heldFixture.env, publishGuildRun(heldFixture.env, heldFixture.objects, withDiscordGlobalLimit(heldFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1));

  assert.ok("event" in heldOfficer);
  assert.equal(heldOfficer.event.publishAt, FUTURE_POST);
  assert.equal(heldOfficer.event.cardPosted, false);
  assert.equal(heldFixture.transitionCount(), 0);

  const unconfirmedFixture = createAdapterFixture({ seed: { kind: "general", status: "published" }, cardPosted: false, cardUnconfirmed: true });

  t.after(() => unconfirmedFixture.close());
  const unconfirmedOfficer = await runEffect(unconfirmedFixture.env, publishGuildRun(unconfirmedFixture.env, unconfirmedFixture.objects, withDiscordGlobalLimit(unconfirmedFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1));

  assert.ok("event" in unconfirmedOfficer);
  assert.equal(unconfirmedOfficer.event.cardUnconfirmed, true);
  assert.equal(unconfirmedFixture.transitionCount(), 0);

  const dungeonFixture = createAdapterFixture({ seed: { kind: "dungeon", status: "published", creatorId: ORGANIZER_ID }, cardPosted: true });

  t.after(() => dungeonFixture.close());
  assert.deepEqual(
    await runEffect(dungeonFixture.env, publishGuildRun(dungeonFixture.env, dungeonFixture.objects, withDiscordGlobalLimit(dungeonFixture.transport, createDiscordGlobalLimit()), organizer, EVENT_ID, 1, T1)),
    { error: "Only a current officer can publish an event.", status: 403 },
  );
  assert.deepEqual(
    await runEffect(dungeonFixture.env, publishGuildRun(dungeonFixture.env, dungeonFixture.objects, withDiscordGlobalLimit(dungeonFixture.transport, createDiscordGlobalLimit()), other, EVENT_ID, 1, T1)),
    { error: "Only the run organizer or a current officer can change this run.", status: 403 },
  );

  const generalFixture = createAdapterFixture({ seed: { kind: "general", status: "published" }, cardPosted: true });

  t.after(() => generalFixture.close());
  assert.deepEqual(
    await runEffect(generalFixture.env, publishGuildRun(generalFixture.env, generalFixture.objects, withDiscordGlobalLimit(generalFixture.transport, createDiscordGlobalLimit()), other, EVENT_ID, 1, T1)),
    { error: "Only a current officer can change this event.", status: 403 },
  );

  const raidFixture = createAdapterFixture({ seed: { kind: "raid", status: "published" }, cardPosted: true });

  t.after(() => raidFixture.close());
  assert.deepEqual(
    await runEffect(raidFixture.env, publishGuildRun(raidFixture.env, raidFixture.objects, withDiscordGlobalLimit(raidFixture.transport, createDiscordGlobalLimit()), other, EVENT_ID, 1, T1)),
    { error: RAID_OFFICER_ONLY, status: 403 },
  );

  const officerNoSendFixture = createAdapterFixture({ memberCanManageChannel: false });

  t.after(() => officerNoSendFixture.close());
  assert.deepEqual(
    await runEffect(officerNoSendFixture.env, publishGuildRun(officerNoSendFixture.env, officerNoSendFixture.objects, withDiscordGlobalLimit(officerNoSendFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1)),
    { error: "You cannot manage this event channel.", status: 403 },
  );
  assert.equal(officerNoSendFixture.transitionCount(), 0);
  const ownerPublished = await runEffect(officerNoSendFixture.env, publishGuildRun(officerNoSendFixture.env, officerNoSendFixture.objects, withDiscordGlobalLimit(officerNoSendFixture.transport, createDiscordGlobalLimit()), owner, EVENT_ID, 1, T1));

  assert.ok("event" in ownerPublished);
  assert.equal(ownerPublished.event.status, "published");

  const botNoSendFixture = createAdapterFixture({ botCanPost: false });

  t.after(() => botNoSendFixture.close());
  assert.deepEqual(
    await runEffect(botNoSendFixture.env, publishGuildRun(botNoSendFixture.env, botNoSendFixture.objects, withDiscordGlobalLimit(botNoSendFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1)),
    { error: "You cannot manage this event channel.", status: 403 },
  );
  assert.equal(botNoSendFixture.transitionCount(), 0);

  const hiddenFixture = createAdapterFixture({ channelVisible: false });

  t.after(() => hiddenFixture.close());
  assert.deepEqual(
    await runEffect(hiddenFixture.env, publishGuildRun(hiddenFixture.env, hiddenFixture.objects, withDiscordGlobalLimit(hiddenFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1)),
    { error: "Event not found.", status: 404 },
  );

  const invalid = await runEffect(draftFixture.env, publishGuildRun(draftFixture.env, draftFixture.objects, withDiscordGlobalLimit(draftFixture.transport, createDiscordGlobalLimit()), officer, "bad-id", 1, T1));

  assert.deepEqual(invalid, { error: "Give eventId and version from guild_runs with period drafts.", status: 400 });

  const published = await runEffect(draftFixture.env, publishGuildRun(draftFixture.env, draftFixture.objects, withDiscordGlobalLimit(draftFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1));

  assert.ok("event" in published);
  assert.equal(published.event.status, "published");
  assert.equal(published.event.version, 2);
  assert.equal(published.event.publishAt, FUTURE_POST);
  assert.deepEqual(draftFixture.transitionArgs, [{ status: "published", now: T1, expectedVersion: 1 }]);

  const repeat = await runEffect(draftFixture.env, publishGuildRun(draftFixture.env, draftFixture.objects, withDiscordGlobalLimit(draftFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1));

  assert.ok("event" in repeat);
  assert.equal(repeat.event.version, 2);
  assert.equal(draftFixture.transitionCount(), 1);

  const raceFixture = createAdapterFixture({
    beforeTransition: (_count, store) => {
      bumpVersion(store);
    },
  });

  t.after(() => raceFixture.close());
  assert.deepEqual(
    await runEffect(raceFixture.env, publishGuildRun(raceFixture.env, raceFixture.objects, withDiscordGlobalLimit(raceFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1)),
    { error: "This event changed. Reload it before saving.", status: 409 },
  );
  assert.equal(raceFixture.harness.current().status, "draft");

  const lostReply = new Error("Lost publish reply");

  const lostFixture = createAdapterFixture({
    failTransition: (count, store) => {
      if (count !== 1) return undefined;
      const saved = store.transition("published", T1, 1);

      assert.ok("event" in saved);

      return lostReply;
    },
  });

  t.after(() => lostFixture.close());
  await assert.rejects(
    runEffect(lostFixture.env, publishGuildRun(lostFixture.env, lostFixture.objects, withDiscordGlobalLimit(lostFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1)),
    error => error === lostReply,
  );
  const recovered = await runEffect(lostFixture.env, publishGuildRun(lostFixture.env, lostFixture.objects, withDiscordGlobalLimit(lostFixture.transport, createDiscordGlobalLimit()), officer, EVENT_ID, 1, T1));

  assert.ok("event" in recovered);
  assert.equal(recovered.event.status, "published");
  assert.equal(lostFixture.transitionCount(), 1);
});

test("website and Activity HTTP publish reuse verified context, guard versions, and recover lost replies without a second version change", async t => {
  const officer = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);
  const organizer = actorOf(ORGANIZER_ID, false);

  for (const surface of ["website", "activity"] as const) {
    const fixture = createAdapterFixture({ seed: { kind: "general", status: "draft", publishAt: FUTURE_POST } });

    t.after(() => fixture.close());

    const post = (actor: EventActor) => postPublish(fixture, actor, surface);

    const hiddenToMember = await post(organizer);

    assert.equal(hiddenToMember.status, 404, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await hiddenToMember.json()), { error: "Event not found." });

    const pathsBefore = fixture.discordPaths.length;
    const readsBefore = fixture.readCount();
    const first = await post(officer);

    assert.equal(first.status, 200, surface);
    const body = Schema.decodeUnknownSync(eventPayloadSchema)(await first.json());

    assert.equal(body.status, "published");
    assert.equal(body.version, 2);
    assert.equal(body.publishAt, FUTURE_POST);
    assert.equal(body.cardPosted, false);
    assert.equal(fixture.readCount() - readsBefore, 1, "HTTP publish must read the event once");
    assert.deepEqual(
      fixture.discordPaths.slice(pathsBefore).filter(path => path.endsWith(`/members/${OFFICER_ID}`)),
      [],
      "HTTP publish must not re-fetch verified actor membership",
    );
    assert.deepEqual(
      fixture.discordPaths.slice(pathsBefore).filter(path => path === `/guilds/${GUILD_ID}/channels`),
      [`/guilds/${GUILD_ID}/channels`, `/guilds/${GUILD_ID}/channels`],
      "HTTP publish must perform only the route's view and manage channel checks with no extra lookup",
    );
    assert.equal(fixture.transitionCount(), 1, surface);

    const repeat = await post(officer);

    assert.equal(repeat.status, 200, surface);
    assert.equal(Schema.decodeUnknownSync(eventPayloadSchema)(await repeat.json()).version, 2);
    assert.equal(fixture.transitionCount(), 2, "a web retry lets the owner finish the index update");

    fixture.setCardFlags(true);
    fixture.setBotCanPost(false);
    const postedNoBot = await post(officer);

    assert.equal(postedNoBot.status, 403, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await postedNoBot.json()), { error: "You cannot manage this event channel." });
    assert.equal(fixture.transitionCount(), 2);
  }

  for (const surface of ["website", "activity"] as const) {
    const noSendFixture = createAdapterFixture({ memberCanManageChannel: false });

    t.after(() => noSendFixture.close());

    const refused = await postPublish(noSendFixture, officer, surface);

    assert.equal(refused.status, 403, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await refused.json()), { error: "You cannot manage this event channel." });
    assert.equal(noSendFixture.transitionCount(), 0);

    const ownDungeonFixture = createAdapterFixture({ seed: { kind: "dungeon", status: "published", creatorId: ORGANIZER_ID }, cardPosted: true });

    t.after(() => ownDungeonFixture.close());

    const ownDenied = await postPublish(ownDungeonFixture, organizer, surface);

    assert.equal(ownDenied.status, 403, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await ownDenied.json()), { error: "Only a current officer can manage event settings." });
    assert.equal(ownDungeonFixture.transitionCount(), 0);

    const raceFixture = createAdapterFixture({
      beforeTransition: (_count, store) => {
        store.moveChannel(OTHER_CHANNEL_ID, T1);
      },
    });

    t.after(() => raceFixture.close());

    const stale = await postPublish(raceFixture, officer, surface);

    assert.equal(stale.status, 409, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await stale.json()), { error: "This event changed. Reload it before saving." });
    assert.equal(raceFixture.harness.current().status, "draft");

    const lostFixture = createAdapterFixture({
      failTransition: (count, store) => {
        if (count !== 1) return undefined;
        const saved = store.transition("published", T1, 1);

        assert.ok("event" in saved);

        return new Error("Lost publication reply");
      },
    });

    t.after(() => lostFixture.close());

    const publish = () => postPublish(lostFixture, officer, surface);

    const lost = await publish();

    assert.equal(lost.status, 503, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await lost.json()), { error: "The publication could not be confirmed." });
    const retry = await publish();

    assert.equal(retry.status, 200, surface);
    assert.equal(Schema.decodeUnknownSync(eventPayloadSchema)(await retry.json()).status, "published");
    assert.equal(lostFixture.transitionCount(), 2, surface);
    assert.equal(lostFixture.harness.current().version, 2);

    const cancelledFixture = createAdapterFixture({ seed: { kind: "general", status: "draft" } });

    t.after(() => cancelledFixture.close());
    cancelledFixture.harness.store.transition("cancelled", T1, 1);

    const cancelled = await postPublish(cancelledFixture, officer, surface);

    assert.equal(cancelled.status, 409, surface);
    assert.deepEqual(Schema.decodeUnknownSync(errorPayloadSchema, strictFields)(await cancelled.json()), { error: "This event cannot be changed." });
  }
});

test("website and Activity check bot send access before an immediate post and allow a future post", async t => {
  const actor = actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]);

  for (const surface of ["website", "activity"] as const) {
    for (const publishAt of [null, FUTURE_POST]) {
      const fixture = createAdapterFixture({ seed: { kind: "general", status: "draft", publishAt }, botCanPost: false });

      t.after(() => fixture.close());

      const response = await postPublish(fixture, actor, surface);

      assert.equal(response.status, publishAt === null ? 403 : 200, surface);
      assert.equal(fixture.transitionCount(), publishAt === null ? 0 : 1, surface);
    }
  }
});

test("a publication retry returns the owner version after a concurrent edit", async t => {
  for (const surface of ["website", "activity"] as const) {
    const fixture = createAdapterFixture({
      seed: { kind: "general", status: "published" },
      beforeTransition: (_, store) => { bumpVersion(store); },
    });

    t.after(() => fixture.close());

    const response = await postPublish(fixture, actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]), surface);

    assert.equal(response.status, 200);
    assert.equal(Schema.decodeUnknownSync(eventPayloadSchema)(await response.json()).version, fixture.harness.current().version);
  }
});

test("a publication retry returns no event when the owner reports a different channel", async t => {
  for (const surface of ["website", "activity"] as const) {
    const fixture = createAdapterFixture({
      seed: { kind: "raid", status: "published" },
      cardPosted: true,
      beforeTransition: (_, store) => { store.moveChannel(OTHER_CHANNEL_ID, T1); },
    });

    t.after(() => fixture.close());

    const response = await postPublish(fixture, actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]), surface);

    assert.equal(fixture.harness.current().channelId, OTHER_CHANNEL_ID);
    assert.equal(response.status, 404, surface);
    assert.deepEqual(await response.json(), { error: "Event not found." });
  }
});
