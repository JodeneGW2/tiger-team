import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  EVENT_CANCEL_SOURCES,
  EventCancelAccess,
  EventCancelCommitUnknown,
  EventCancelDenied,
  EventCancelEvidenceUnavailable,
  EventCancelOwner,
  EventCancelRequest,
  eventCancel,
  eventCancelContract,
  type AuthorizedEventCancel,
  type EventCancelAccessRequest,
  type EventCancelApplyRequest,
  type EventCancelOwnerResult,
  type EventCancelSnapshot,
  type EventCancelSource,
} from "../src/capabilities/event-cancel.ts";
import type { EventActor } from "../src/events-access.ts";
import { runEventCancel, type EventCancelEnv, type ManagedRunLookup } from "../src/events-cancel-action.ts";
import { decodeEventInputStripped, type EventChange, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { RAID_OFFICER_ONLY, cancelGuildRun, cancelRaidEvent, managedRun, type RunCreateEnv } from "../src/events-runs.ts";
import type { EventStore } from "../src/events-store.ts";
import { openEventStore, type SeedOptions } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, invokeCapability as invoke, projectCapability as projection, runCapability as run } from "./run-effect.ts";

const EVENT_ID = "0123456789abcdef";

const OTHER_EVENT_ID = "fedcba9876543210";

const GUILD_ID = "200000000000000001";

const CHANNEL_ID = "300000000000000001";

const BOT_ID = "100000000000000001";

const OFFICER_ROLE_ID = "500000000000000001";

const ORGANIZER_ID = "400000000000000001";

const OTHER_ID = "400000000000000002";

const OFFICER_ID = "400000000000000003";

const SECRET = "synthetic-form-secret-with-more-than-32-characters";

const T0 = "2026-12-16T18:00:00.000Z";

const T1 = "2026-12-16T18:05:00.000Z";

const AFTER_END = "2026-12-17T22:01:00.000Z";

const VIEW_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const FULL_PERMISSIONS = String((1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n));

const assertActorFits = (actor: EventActor): AuthorizedEventCancel["actor"] => actor;

const assertSnapshotFits = (event: GuildEvent): EventCancelSnapshot => event;

const assertChangeFits = (change: EventChange): EventCancelOwnerResult => change;

const assertStubCallFits = (stub: EventObjectStub, request: EventCancelApplyRequest): Promise<EventCancelOwnerResult> => (
  stub.transition("cancelled", request.now, request.expectedVersion)
);

const assertManagedRunFits: ManagedRunLookup = managedRun;

void [assertActorFits, assertSnapshotFits, assertChangeFits, assertStubCallFits, assertManagedRunFits];

function actorOf(memberId: string, canManage = false, roles: readonly string[] = []): EventActor {
  return { memberId, displayName: `Member ${memberId.slice(-1)}`, roles, canManage, isOwner: false };
}

function createStoreHarness() {
  return openEventStore({
    kind: "dungeon",
    status: "published",
    creator: () => ORGANIZER_ID,
  });
}

interface ServiceOptions {
  readonly store: EventStore;
  readonly source?: EventCancelSource | undefined;
  readonly now?: string | undefined;
  readonly actor?: EventActor | undefined;
  readonly authorize?: ((request: EventCancelAccessRequest) => Effect.Effect<AuthorizedEventCancel, EventCancelDenied | EventCancelEvidenceUnavailable>) | undefined;
  readonly cancel?: ((request: EventCancelApplyRequest) => Effect.Effect<EventCancelOwnerResult, EventCancelCommitUnknown>) | undefined;
}

function buildServices(options: ServiceOptions) {
  const source = options.source ?? "chat";
  const now = options.now ?? T1;
  const actor = options.actor ?? actorOf(ORGANIZER_ID);
  const authCalls: EventCancelAccessRequest[] = [];
  const ownerCalls: EventCancelApplyRequest[] = [];

  const services = Context.make(EventCancelRequest, { source }).pipe(
    Context.add(RequestTime, { now }),
    Context.add(EventCancelAccess, {
      authorize: request => {
        authCalls.push(request);

        if (options.authorize !== undefined) return options.authorize(request);
        const snapshot = options.store.read();

        if (snapshot === null) {
          return Effect.fail(new EventCancelDenied({ status: 404, reason: "not_found", message: "Event not found." }));
        }

        return Effect.succeed({ actor, event: snapshot });
      },
    }),
    Context.add(EventCancelOwner, {
      cancel: request => {
        ownerCalls.push(request);

        if (options.cancel !== undefined) return options.cancel(request);

        return Effect.succeed(options.store.transition("cancelled", request.now, request.expectedVersion));
      },
    }),
  );

  return { services, authCalls, ownerCalls };
}

interface AdapterFixtureOptions {
  readonly seed?: SeedOptions | null | undefined;
  readonly cardPosted?: boolean | undefined;
  readonly channelVisible?: boolean | undefined;
  readonly botCanPost?: boolean | undefined;
  readonly memberCanManageChannel?: boolean | undefined;
  readonly memberStatus?: Record<string, 200 | 404 | 503> | undefined;
  readonly failRead?: (() => Error) | undefined;
  readonly failChannels?: (() => Error) | undefined;
  readonly failTransition?: (() => Error) | undefined;
  readonly beforeRead?: ((count: number, store: EventStore) => void) | undefined;
  readonly beforeTransition?: ((count: number, store: EventStore) => void) | undefined;
}

function bumpVersion(store: EventStore): void {
  const current = store.read();

  assert.ok(current !== null, "event must exist before concurrent bump");
  const updated = store.edit(decodeEventInputStripped({ ...current, title: `${current.title} updated` }), current.version, T1);

  assert.ok("event" in updated, "concurrent edit must succeed");
}

function createAdapterFixture(t: TestContext, options: AdapterFixtureOptions) {
  const harness = createStoreHarness();
  const { d1, database } = openMigratedDatabase();
  const seeded = options.seed === null ? null : harness.seed(options.seed);
  const discordPaths: string[] = [];
  const transitionArgs: Array<{ readonly status: "published" | "cancelled"; readonly now: string; readonly expectedVersion: number | undefined }> = [];
  let readCount = 0;
  let transitionCount = 0;

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other', 'raider', '[]', ?)").run(OTHER_ID, T0);

  const unused = async (): Promise<never> => {
    throw new Error("Unexpected event stub call during cancellation.");
  };

  const stubFor = (name: string): EventObjectStub => ({
    create: unused,
    signup: unused,
    edit: unused,
    wake: unused,
    read: async () => {
      readCount += 1;
      options.beforeRead?.(readCount, harness.store);

      if (options.failRead !== undefined) throw options.failRead();

      if (name !== (seeded?.id ?? EVENT_ID)) return null;
      const snapshot = harness.store.read();

      if (snapshot === null || options.cardPosted !== true) return snapshot;

      return { ...snapshot, cardPosted: true };
    },
    transition: async (status, at, expectedVersion) => {
      transitionCount += 1;
      transitionArgs.push({ status, now: at, expectedVersion });
      options.beforeTransition?.(transitionCount, harness.store);

      if (options.failTransition !== undefined) throw options.failTransition();

      return harness.store.transition(status, at, expectedVersion);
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
        { id: OFFICER_ROLE_ID, permissions: options.memberCanManageChannel === false ? VIEW_PERMISSIONS : FULL_PERMISSIONS },
      ]);
    }

    if (path === `/guilds/${GUILD_ID}/channels`) {
      const overwrites = options.botCanPost === false
        ? [{ id: BOT_ID, type: 1, allow: VIEW_PERMISSIONS, deny: String(1n << 11n) }]
        : [{ id: BOT_ID, type: 1, allow: FULL_PERMISSIONS, deny: "0" }];

      return Response.json([{ id: CHANNEL_ID, guild_id: GUILD_ID, name: "runs", type: 0, permission_overwrites: overwrites }]);
    }

    if (path === "/users/@me") return Response.json({ id: BOT_ID });

    if (path === `/guilds/${GUILD_ID}/members/${BOT_ID}`) return Response.json({ user: { id: BOT_ID }, roles: [] });

    if (path === `/guilds/${GUILD_ID}`) return Response.json({ owner_id: "900000000000000001" });

    if (path.startsWith(`/guilds/${GUILD_ID}/members/`)) {
      const memberId = path.slice(`/guilds/${GUILD_ID}/members/`.length);
      const status = options.memberStatus?.[memberId] ?? 200;

      if (status !== 200) return new Response(null, { status });

      return Response.json({
        user: { id: memberId, username: `member-${memberId.slice(-1)}` },
        roles: memberId === OFFICER_ID ? [OFFICER_ROLE_ID] : [],
      });
    }

    throw new Error(`Unexpected Discord path: ${path}`);
  };

  const env: WithDb<RunCreateEnv> = {
    DB: d1,
    FORM_SECRET: SECRET,
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE_ID }),
    EVENT_OBJECT: objects,
  };

  t.after(() => {
    harness.db.close();
    database.close();
  });

  return {
    env,
    objects,
    transport,
    harness,
    database,
    seeded,
    discordPaths,
    transitionArgs,
    readCount: () => readCount,
    transitionCount: () => transitionCount,
    cancel: (actor: EventActor) => runEffect(env, cancelGuildRun(env, objects, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), actor, EVENT_ID, 1, T1)),
  };
}

test("event-cancel capability stays independent of bot adapters and runtime bindings", () => {
  const source = readFileSync(new URL("../src/capabilities/event-cancel.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0, "capability module must declare imports");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `capability must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:"), `capability must stay runtime-independent: ${specifier}`);
  }

  assert.equal(eventCancelContract.name, "event_cancel");
  assert.deepEqual(eventCancelContract.annotations, { readOnly: false, destructive: true, idempotent: true, openWorld: false });
});

test("eventCancel rejects invalid input and excess fields before calling authorize or owner", async t => {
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
    { eventId: EVENT_ID, version: -2 },
    { eventId: EVENT_ID, version: 1.5 },
    { eventId: EVENT_ID, version: "1" },
    { eventId: EVENT_ID, version: 1, extra: true },
    { eventId: EVENT_ID, version: 1, memberId: OFFICER_ID },
    { eventId: EVENT_ID, version: 1, source: "raid_event" },
    { eventId: EVENT_ID, version: 1, now: T0 },
  ];

  for (const payload of invalidInputs) {
    const ctx = buildServices({ store: harness.store });
    const result = await run(eventCancel, payload, ctx.services);

    assert.ok(Result.isFailure(result), `expected invalid input failure for ${JSON.stringify(payload)}`);
    assert.ok(result.failure instanceof InvalidInput);
    assert.equal(ctx.authCalls.length, 0);
    assert.equal(ctx.ownerCalls.length, 0);
  }
});

test("eventCancel separates denied refusals and unavailable evidence with zero owner writes", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  harness.seed();

  const denied = buildServices({
    store: harness.store,
    authorize: () => Effect.fail(new EventCancelDenied({ status: 403, reason: "not_allowed", message: RAID_OFFICER_ONLY })),
  });

  const deniedResult = await run(eventCancel, { eventId: EVENT_ID, version: 1 }, denied.services);

  assert.ok(Result.isFailure(deniedResult));
  assert.ok(!(deniedResult.failure instanceof InvalidInput));
  assert.deepEqual(deniedResult.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "not_allowed",
    status: 403,
    message: RAID_OFFICER_ONLY,
  });
  assert.equal(denied.ownerCalls.length, 0);

  const unavailable = buildServices({
    store: harness.store,
    authorize: () => Effect.fail(new EventCancelEvidenceUnavailable({ reason: "access", message: "Event access could not be checked. Try again." })),
  });

  const unavailableResult = await run(eventCancel, { eventId: EVENT_ID, version: 1 }, unavailable.services);

  assert.ok(Result.isFailure(unavailableResult));
  assert.ok(!(unavailableResult.failure instanceof InvalidInput));
  assert.deepEqual(unavailableResult.failure, {
    outcome: "unavailable_evidence",
    eventId: EVENT_ID,
    source: "chat",
    message: "Event access could not be checked. Try again.",
  });
  assert.equal(unavailable.ownerCalls.length, 0);
  assert.equal(harness.current().status, "published");
});

test("eventCancel enforces expected version on active events and returns unchanged on cancelled repeats", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  const created = harness.seed();
  const project = projection(eventCancel);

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
    outcome: "cancelled",
    eventId: EVENT_ID,
    source: "chat",
    version: created.version + 1,
    status: "cancelled",
  });
  assert.deepEqual(applied.ownerCalls, [{ eventId: EVENT_ID, expectedVersion: created.version, now: T1 }]);
  assert.equal(harness.current().status, "cancelled");

  const repeatStale = buildServices({ store: harness.store, now: T1 });
  const repeatResult = await project({ eventId: EVENT_ID, version: created.version }, repeatStale.services);

  assert.ok(Result.isSuccess(repeatResult));
  assert.deepEqual(repeatResult.success.json, {
    outcome: "unchanged",
    eventId: EVENT_ID,
    source: "chat",
    version: created.version + 1,
    status: "cancelled",
  });
  assert.equal(repeatStale.ownerCalls.length, 0);
});

test("eventCancel propagates draft cancel, concurrent owner race, ended conflict, deletion gone, and unknown commit", async t => {
  const draftHarness = createStoreHarness();

  t.after(() => draftHarness.db.close());
  draftHarness.seed({ kind: "general", status: "draft", creatorId: OFFICER_ID });
  const draftDecision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({ store: draftHarness.store, actor: actorOf(OFFICER_ID, true) }).services);

  assert.equal(draftDecision.outcome, "cancelled");
  assert.equal(draftHarness.current().status, "cancelled");

  const raceHarness = createStoreHarness();

  t.after(() => raceHarness.db.close());
  raceHarness.seed();

  const raceDecision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: raceHarness.store,
    cancel: request => {
      raceHarness.store.signup(OTHER_ID, "Other", "dps", T1);

      return Effect.succeed(raceHarness.store.transition("cancelled", request.now, request.expectedVersion));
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
  assert.equal(raceHarness.current().status, "published");

  const concurrentCancelHarness = createStoreHarness();

  t.after(() => concurrentCancelHarness.db.close());
  concurrentCancelHarness.seed();

  const concurrentCancel = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: concurrentCancelHarness.store,
    cancel: request => {
      concurrentCancelHarness.store.transition("cancelled", T1, 1);

      return Effect.succeed(concurrentCancelHarness.store.transition("cancelled", request.now, request.expectedVersion));
    },
  }).services);

  assert.deepEqual(concurrentCancel, {
    outcome: "cancelled",
    eventId: EVENT_ID,
    source: "chat",
    version: 2,
    status: "cancelled",
  });

  const endedHarness = createStoreHarness();

  t.after(() => endedHarness.db.close());
  endedHarness.seed();
  const endedDecision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({ store: endedHarness.store, now: AFTER_END }).services);

  assert.deepEqual(endedDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "conflict",
    status: 409,
    message: "This event cannot be changed.",
  });

  const goneHarness = createStoreHarness();

  t.after(() => goneHarness.db.close());
  goneHarness.seed();
  const staleSnapshot = goneHarness.current();
  goneHarness.store.transition("cancelled", T1, 1);
  goneHarness.store.beginRemoval(2);

  const goneDecision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: goneHarness.store,
    authorize: () => Effect.succeed({ actor: actorOf(ORGANIZER_ID), event: staleSnapshot }),
  }).services);

  assert.deepEqual(goneDecision, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "chat",
    reason: "gone",
    status: 410,
    message: "This run was deleted or is being deleted.",
  });

  const unknownDecision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
    store: endedHarness.store,
    cancel: () => Effect.fail(new EventCancelCommitUnknown({ message: "The cancellation could not be confirmed." })),
  }).services);

  assert.deepEqual(unknownDecision, {
    outcome: "unknown_commit",
    eventId: EVENT_ID,
    source: "chat",
    message: "The cancellation could not be confirmed.",
  });
});

test("eventCancel dies on broken adapter or owner invariants", async t => {
  const harness = createStoreHarness();

  t.after(() => harness.db.close());
  const created = harness.seed();

  await assert.rejects(
    run(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: actorOf("   "), event: created }),
    }).services),
    /empty memberId/u,
  );

  await assert.rejects(
    run(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      authorize: () => Effect.succeed({ actor: actorOf(ORGANIZER_ID), event: { ...created, id: OTHER_EVENT_ID } }),
    }).services),
    /different event/u,
  );

  await assert.rejects(
    run(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      cancel: () => Effect.succeed({ event: { id: OTHER_EVENT_ID, version: 2, status: "cancelled" } }),
    }).services),
    /different event/u,
  );

  await assert.rejects(
    run(eventCancel, { eventId: EVENT_ID, version: 1 }, buildServices({
      store: harness.store,
      cancel: () => Effect.succeed({ event: { id: EVENT_ID, version: 2, status: "published" } }),
    }).services),
    /non-cancelled event/u,
  );
});

test("eventCancel produces identical normalized decisions across declared sources", async () => {
  const outcomes: Array<Omit<Awaited<ReturnType<typeof invoke<typeof eventCancelContract, never>>>, "source">> = [];

  for (const source of EVENT_CANCEL_SOURCES) {
    const harness = createStoreHarness();

    try {
      harness.seed();
      const ctx = buildServices({ store: harness.store, source });
      const decision = await invoke(eventCancel, { eventId: EVENT_ID, version: 1 }, ctx.services);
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

test("runEventCancel separates missing bindings, membership refusals, outages, read faults, access faults, and unknown commits", async t => {
  const fixture = createAdapterFixture(t, {
    memberStatus: {
      [OTHER_ID]: 404,
      [ORGANIZER_ID]: 503,
    },
  });


  const noSecret: WithDb<EventCancelEnv> = { ...fixture.env, FORM_SECRET: "" };
  const missingSecret = await runEffect(noSecret, runEventCancel(noSecret, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }, managedRun));

  assert.equal(missingSecret.kind, "unavailable_evidence");
  assert.equal(missingSecret.decision.message, "Events are not available here.");
  assert.equal(fixture.discordPaths.length, 0);

  const { EVENT_OBJECT: _omitted, ...withoutObjects } = fixture.env;
  const missingObjects = await runEffect(withoutObjects, runEventCancel(withoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, source: "chat", now: T1 }, managedRun));

  assert.equal(missingObjects.kind, "unavailable_evidence");
  assert.equal(fixture.discordPaths.length, 0);

  const nonMember = await runEffect(fixture.env, runEventCancel(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: OTHER_ID, eventId: EVENT_ID, version: 1, source: "raid_event", now: T1 }, managedRun));

  assert.equal(nonMember.kind, "refused");
  assert.equal(nonMember.decision.status, 403);
  assert.equal(nonMember.decision.reason, "not_allowed");
  assert.equal(fixture.transitionCount(), 0);

  const outage = await runEffect(fixture.env, runEventCancel(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: EVENT_ID, version: 1, source: "raid_event", now: T1 }, managedRun));

  assert.equal(outage.kind, "unavailable_evidence");
  assert.equal(fixture.transitionCount(), 0);

  await assert.rejects(
    runEffect(fixture.env, runEventCancel(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER_ID,
      verifiedMember: actorOf(ORGANIZER_ID),
      eventId: EVENT_ID,
      version: 1,
      source: "chat",
      now: T1,
    }, managedRun)),
    /Verified actor does not match memberId/u,
  );

  const readError = new Error("storage offline");
  const readFaultFixture = createAdapterFixture(t, { failRead: () => readError });

  const readFault = await runEffect(readFaultFixture.env, runEventCancel(readFaultFixture.env, withDiscordGlobalLimit(readFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, source: "chat", now: T1 }, managedRun));

  assert.equal(readFault.kind, "unavailable_evidence");
  assert.equal(readFault.decision.message, "The event could not be read. Try again.");
  assert.equal(readFault.cause, readError);

  const channelError = new Error("discord timeout");
  const channelFaultFixture = createAdapterFixture(t, { failChannels: () => channelError });

  const channelFault = await runEffect(channelFaultFixture.env, runEventCancel(channelFaultFixture.env, withDiscordGlobalLimit(channelFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, source: "chat", now: T1 }, managedRun));

  assert.equal(channelFault.kind, "unavailable_evidence");
  assert.equal(channelFault.decision.message, "Event access could not be checked. Try again.");
  assert.equal(channelFault.cause, channelError);

  const commitError = new Error("rpc dropped");
  const commitFaultFixture = createAdapterFixture(t, { failTransition: () => commitError });

  const commitFault = await runEffect(commitFaultFixture.env, runEventCancel(commitFaultFixture.env, withDiscordGlobalLimit(commitFaultFixture.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, source: "chat", now: T1 }, managedRun));

  assert.equal(commitFault.kind, "unknown_commit");
  assert.equal(commitFault.decision.message, "The cancellation could not be confirmed.");
  assert.equal(commitFault.cause, commitError);
});

test("cancelGuildRun enforces access, raid restrictions, bot post rules, version checks, and exact failure propagation", async t => {
  const heldRaidFixture = createAdapterFixture(t, { seed: { kind: "raid", creatorId: ORGANIZER_ID } });

  assert.deepEqual(
    await heldRaidFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: "Event not found.", status: 404 },
  );

  const raidFixture = createAdapterFixture(t, { seed: { kind: "raid", creatorId: ORGANIZER_ID }, cardPosted: true });

  assert.deepEqual(
    await raidFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: RAID_OFFICER_ONLY, status: 403 },
  );
  assert.equal(raidFixture.transitionCount(), 0);

  const generalFixture = createAdapterFixture(t, { seed: { kind: "general", creatorId: ORGANIZER_ID } });

  assert.deepEqual(
    await generalFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: "Only a current officer can change this event.", status: 403 },
  );

  const memberRaidFixture = createAdapterFixture(t, { seed: { kind: "unofficial_raid", creatorId: ORGANIZER_ID } });

  assert.deepEqual(
    await memberRaidFixture.cancel(actorOf(OTHER_ID)),
    { error: "Only the run organizer or a current officer can change this run.", status: 403 },
  );
  const memberRaidCancelled = await memberRaidFixture.cancel(actorOf(ORGANIZER_ID));

  assert.ok("event" in memberRaidCancelled);
  assert.equal(memberRaidCancelled.event.status, "cancelled");

  const officerNoManageFixture = createAdapterFixture(t, { seed: { kind: "raid", creatorId: ORGANIZER_ID }, memberCanManageChannel: false });

  assert.deepEqual(
    await officerNoManageFixture.cancel(actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID])),
    { error: "You cannot manage this event channel.", status: 403 },
  );

  const hiddenFixture = createAdapterFixture(t, { channelVisible: false });

  assert.deepEqual(
    await hiddenFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: "Event not found.", status: 404 },
  );

  const postedNoBotFixture = createAdapterFixture(t, { cardPosted: true, botCanPost: false });

  assert.deepEqual(
    await postedNoBotFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: "You cannot manage this event channel.", status: 403 },
  );
  assert.equal(postedNoBotFixture.transitionCount(), 0);

  const unpostedNoBotFixture = createAdapterFixture(t, { cardPosted: false, botCanPost: false });

  const unpostedCancelled = await unpostedNoBotFixture.cancel(actorOf(ORGANIZER_ID));

  assert.ok("event" in unpostedCancelled);
  assert.equal(unpostedCancelled.event.status, "cancelled");
  assert.deepEqual(unpostedNoBotFixture.transitionArgs, [{ status: "cancelled", now: T1, expectedVersion: 1 }]);

  const repeat = await unpostedNoBotFixture.cancel(actorOf(ORGANIZER_ID));

  assert.ok("event" in repeat);
  assert.equal(repeat.event.version, 2);
  assert.equal(unpostedNoBotFixture.transitionCount(), 1);

  const invalid = await runEffect(raidFixture.env, cancelGuildRun(raidFixture.env, raidFixture.objects, withDiscordGlobalLimit(raidFixture.transport, createDiscordGlobalLimit()), actorOf(OFFICER_ID, true, [OFFICER_ROLE_ID]), "bad-id", 1, T1));

  assert.equal("error" in invalid && invalid.status === 400, true);
  assert.equal(raidFixture.transitionCount(), 0);

  const raceFixture = createAdapterFixture(t, {
    beforeTransition: (_count, store) => {
      bumpVersion(store);
    },
  });

  assert.deepEqual(
    await raceFixture.cancel(actorOf(ORGANIZER_ID)),
    { error: "This event changed. Reload it before saving.", status: 409 },
  );
  assert.equal(raceFixture.harness.current().status, "published");

  const leaseError = new LeaseLost("The lease of the run was taken.");

  for (const config of [{ failRead: () => leaseError }, { failChannels: () => leaseError }, { failTransition: () => leaseError }]) {
    const leaseFixture = createAdapterFixture(t, config);

    await assert.rejects(
      leaseFixture.cancel(actorOf(ORGANIZER_ID)),
      error => error === leaseError,
    );
  }

  const dropped = new Error("dropped transition");
  const droppedFixture = createAdapterFixture(t, { failTransition: () => dropped });

  await assert.rejects(
    droppedFixture.cancel(actorOf(ORGANIZER_ID)),
    error => error === dropped,
  );
});

test("cancelRaidEvent preserves missing-binding, membership, raid-officer, race, repeat, and fault semantics", async t => {
  const fixture = createAdapterFixture(t, {
    seed: { kind: "raid", creatorId: ORGANIZER_ID },
    cardPosted: true,
    memberStatus: { [OTHER_ID]: 503 },
  });


  const { EVENT_OBJECT: _omitted, ...noObjects } = fixture.env;
  assert.deepEqual(
    await runEffect(noObjects, cancelRaidEvent(noObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1)),
    { error: "Events are not available yet.", status: 404 },
  );
  assert.equal(fixture.discordPaths.length, 0);

  assert.deepEqual(
    await runEffect(fixture.env, cancelRaidEvent(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), EVENT_ID, OTHER_ID, T1)),
    { error: "Guild membership could not be checked.", status: 403 },
  );
  assert.equal(fixture.readCount(), 0);

  assert.deepEqual(
    await runEffect(fixture.env, cancelRaidEvent(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), OTHER_EVENT_ID, OFFICER_ID, T1)),
    { error: "Event not found.", status: 404 },
  );
  assert.equal(fixture.transitionCount(), 0);

  assert.deepEqual(
    await runEffect(fixture.env, cancelRaidEvent(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), EVENT_ID, ORGANIZER_ID, T1)),
    { error: RAID_OFFICER_ONLY, status: 403 },
  );
  assert.equal(fixture.transitionCount(), 0);

  const cancelled = await runEffect(fixture.env, cancelRaidEvent(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1));

  assert.ok("event" in cancelled);
  assert.equal(cancelled.event.status, "cancelled");
  assert.equal(fixture.transitionCount(), 1);
  assert.deepEqual(fixture.transitionArgs, [{ status: "cancelled", now: T1, expectedVersion: 1 }]);

  const repeat = await runEffect(fixture.env, cancelRaidEvent(fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1));

  assert.ok("event" in repeat);
  assert.equal(repeat.event.version, 2);
  assert.equal(fixture.transitionCount(), 1);

  const readRaceFixture = createAdapterFixture(t, {
    seed: { kind: "raid", creatorId: OFFICER_ID },
    beforeRead: (count, store) => {
      if (count === 2) bumpVersion(store);
    },
  });

  assert.deepEqual(
    await runEffect(readRaceFixture.env, cancelRaidEvent(readRaceFixture.env, withDiscordGlobalLimit(readRaceFixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1)),
    { error: "This event changed. Reload it before saving.", status: 409 },
  );
  assert.equal(readRaceFixture.transitionCount(), 0);

  const writeRaceFixture = createAdapterFixture(t, {
    seed: { kind: "raid", creatorId: OFFICER_ID },
    beforeTransition: (_count, store) => {
      bumpVersion(store);
    },
  });

  assert.deepEqual(
    await runEffect(writeRaceFixture.env, cancelRaidEvent(writeRaceFixture.env, withDiscordGlobalLimit(writeRaceFixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1)),
    { error: "This event changed. Reload it before saving.", status: 409 },
  );
  assert.equal(writeRaceFixture.harness.current().status, "published");

  const raidDropped = new Error("raid transition dropped");
  const raidDroppedFixture = createAdapterFixture(t, { seed: { kind: "raid", creatorId: OFFICER_ID }, failTransition: () => raidDropped });

  await assert.rejects(
    runEffect(raidDroppedFixture.env, cancelRaidEvent(raidDroppedFixture.env, withDiscordGlobalLimit(raidDroppedFixture.transport, createDiscordGlobalLimit()), EVENT_ID, OFFICER_ID, T1)),
    error => error === raidDropped,
  );
});

test("runEventCancel ignores an extra verified property and still requires EVENT_OBJECT", async t => {
  const fixture = createAdapterFixture(t, { seed: { kind: "raid", creatorId: OFFICER_ID } });
  const envWithoutObjects = { ...fixture.env, EVENT_OBJECT: undefined };

  const request = {
    eventId: EVENT_ID,
    version: 1,
    memberId: OFFICER_ID,
    source: "chat" as const,
    now: T1,
    verified: {
      stub: fixture.env.EVENT_OBJECT?.getByName(EVENT_ID),
      event: fixture.harness.current(),
      actor: { memberId: OFFICER_ID, name: "Officer", roles: [], isOfficer: true },
    },
  };

  const result = await runEffect(envWithoutObjects, runEventCancel(envWithoutObjects, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), request, managedRun));

  assert.equal(result.kind, "unavailable_evidence");
  assert.equal(fixture.transitionCount(), 0);
});
