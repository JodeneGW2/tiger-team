import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import { createDiscordGlobalLimit, withDiscordGlobalLimit, type DiscordFetch } from "@tiger/core/discord";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { externalRunner, type EventActionFailure } from "../src/events-access.ts";
import { failedAction } from "../src/events-action-outcome.ts";
import { runEventCancelSeries } from "../src/events-cancel-series-action.ts";
import { runEventCreate } from "../src/events-create-action.ts";
import { runEventDelete } from "../src/events-delete-action.ts";
import { decodeEventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventObjectStub } from "../src/events-object.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { EventAccessStore } from "../src/stores/event-access-store.ts";
import { EventCalendarStore } from "../src/stores/event-calendar-store.ts";
import { EventRepeatStore } from "../src/stores/event-repeat-store.ts";
import { EventSeriesStore } from "../src/stores/event-series-store.ts";
import { runLayer, runPure } from "./run-effect.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const FUTURE = "2027-01-10T02:00:00.000Z";

const FUTURE_END = "2027-01-10T04:00:00.000Z";

const GUILD = "200000000000000001";

const MEMBER = "400000000000000001";

const CHANNEL = "300000000000000001";

const EVENT_ID = "abcdef0123456789";

const SERIES_ID = "fedcba9876543210";

const SECRET = "synthetic-form-secret-with-more-than-32-characters";

const baseInput = decodeEventInput({
  title: "Synthetic Run",
  description: "Synthetic",
  startsAt: FUTURE,
  endsAt: FUTURE_END,
  timeZone: "America/Chicago",
  channelId: CHANNEL,
  status: "published",
  options: [{ id: "yes", label: "Attend", capacity: null }],
});

const baseEvent: GuildEvent = {
  ...baseInput,
  id: EVENT_ID,
  status: "published",
  creatorId: MEMBER,
  createdAt: NOW,
  updatedAt: NOW,
  version: 1,
  attendees: [],
};

const baseActor = {
  memberId: MEMBER,
  displayName: "Member",
  roles: [],
  canManage: true,
  isOwner: true,
};

const baseChannel = { id: CHANNEL, name: "events", canManageThreads: true };

function makeStub(event: GuildEvent = baseEvent): EventObjectStub {
  return {
    read: async () => event,
    create: async () => ({ event }),
    signup: async () => ({ event }),
    edit: async () => ({ event }),
    transition: async () => ({ event }),
    remove: async () => ({ removed: true as const }),
    wake: async () => undefined,
  };
}

function makeTransport(): DiscordFetch {
  const raw: typeof fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.pathname === `/api/v10/guilds/${GUILD}/members/${MEMBER}`) {
      return Response.json({ user: { id: MEMBER, username: "Member" }, roles: [], pending: false });
    }

    if (url.pathname === `/api/v10/guilds/${GUILD}`) return Response.json({ owner_id: MEMBER });

    return new Response(null, { status: 404 });
  };

  return withDiscordGlobalLimit(raw, createDiscordGlobalLimit());
}

function makeEnv(stub: EventObjectStub = makeStub()) {
  return {
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD,
    FORM_SECRET: SECRET,
    EVENT_OBJECT: { getByName: () => stub },
  };
}

function openFixture(t: TestContext) {
  const { database, d1 } = openMigratedDatabase();
  t.after(() => { database.close(); });
  database.prepare("INSERT INTO members (id, display_name, rank, joined_at) VALUES (?, 'Member', 'gm', ?)").run(MEMBER, NOW);

  return { database, d1 };
}

interface InterruptProbe {
  readonly waitAndRecord: <A>() => Effect.Effect<A, D1Failed>;
  readonly assertInterrupted: <A, E, R>(program: Effect.Effect<A, E, R>, label: string) => Effect.Effect<void, never, R>;
}

function makeInterruptProbe(): InterruptProbe {
  const entered = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let interrupted = false;

  const waitAndRecord = <A>(): Effect.Effect<A, D1Failed> =>
    Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.onInterrupt(() => Effect.sync(() => { interrupted = true; })),
      Effect.andThen(Effect.die(new Error("store call completed instead of interrupting"))),
    );

  const assertInterrupted = <A, E, R>(program: Effect.Effect<A, E, R>, label: string): Effect.Effect<void, never, R> =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      const wasInterrupted = interrupted;
      yield* Deferred.succeed(release, undefined);
      assert.equal(wasInterrupted, true, `${label}: interrupting the action must interrupt the in-flight store Effect`);
    });

  return { waitAndRecord, assertInterrupted };
}

function blockingAccessLayer(d1: D1Database, probe: InterruptProbe) {
  return Layer.effect(
    EventAccessStore,
    Effect.map(EventAccessStore, store => ({
      ...store,
      readActiveMemberRank: () => probe.waitAndRecord<string | null>(),
    })),
  ).pipe(Layer.provide(EventAccessStore.layer(d1)));
}

function blockingCalendarLayer(d1: D1Database, probe: InterruptProbe) {
  return Layer.effect(
    EventCalendarStore,
    Effect.map(EventCalendarStore, store => ({
      ...store,
      hasCalendarCopies: () => probe.waitAndRecord<boolean>(),
    })),
  ).pipe(Layer.provide(EventCalendarStore.layer(d1)));
}

function blockingSeriesLayer(d1: D1Database, probe: InterruptProbe) {
  return Layer.effect(
    EventSeriesStore,
    Effect.map(EventSeriesStore, store => ({
      ...store,
      markCancelled: () => probe.waitAndRecord<void>(),
    })),
  ).pipe(Layer.provide(EventSeriesStore.layer(d1)));
}

test("FG-D event actions propagate fiber interruption to store Effects", async t => {
  const { d1 } = openFixture(t);
  const env = makeEnv();
  const transport = makeTransport();

  {
    const probe = makeInterruptProbe();
    const layer = Layer.mergeAll(blockingAccessLayer(d1, probe), EventRepeatStore.layer(d1), EventSeriesStore.layer(d1));

    await runLayer(layer, probe.assertInterrupted(runEventCreate(env, transport, {
      memberId: MEMBER,
      channels: [baseChannel],
      input: baseInput,
      key: "fg-d-interrupt-create",
      source: "website",
      now: NOW,
      requireOfficer: true,
    }), "runEventCreate"));
  }

  {
    const probe = makeInterruptProbe();
    const cancelledEvent: GuildEvent = { ...baseEvent, kind: "raid", status: "cancelled" };
    const layer = Layer.mergeAll(EventAccessStore.layer(d1), blockingCalendarLayer(d1, probe));

    await runLayer(layer, probe.assertInterrupted(runEventDelete(env, transport, {
      memberId: MEMBER,
      verified: { actor: baseActor, channel: baseChannel, event: cancelledEvent, stub: makeStub(cancelledEvent) },
      eventId: EVENT_ID,
      version: 1,
      source: "website",
    }), "runEventDelete"));
  }

  {
    const probe = makeInterruptProbe();
    const seriesEvent: GuildEvent = { ...baseEvent, kind: "raid", seriesId: SERIES_ID };
    const layer = Layer.mergeAll(EventAccessStore.layer(d1), blockingSeriesLayer(d1, probe));

    await runLayer(layer, probe.assertInterrupted(runEventCancelSeries(makeEnv(makeStub(seriesEvent)), transport, {
      memberId: MEMBER,
      verified: { actor: baseActor, channel: baseChannel, event: seriesEvent, stub: makeStub(seriesEvent) },
      eventId: EVENT_ID,
      source: "website",
      now: NOW,
    }), "runEventCancelSeries"));
  }
});

test("externalRunner classifies rejections, skips recorder on interrupt, and failedAction preserves top-level keys", async () => {
  const recorded: EventActionFailure[] = [];
  const runExternal = externalRunner(failure => { recorded.push(failure); }, Context.empty());

  const d1Error = new D1Failed({ operation: "test.store", cause: new Error("store down") });
  const d1Exit = await runPure(Effect.exit(runExternal(Effect.fail(d1Error), () => "failed" as const)));

  assert.ok(Exit.isFailure(d1Exit));
  assert.deepEqual(Cause.findErrorOption(d1Exit.cause), Option.some("failed"));
  assert.deepEqual(recorded.pop(), { cause: { kind: "store", error: d1Error } });

  const plainError = new Error("ordinary error");
  const errExit = await runPure(Effect.exit(runExternal(() => Promise.reject(plainError), () => "failed" as const)));

  assert.ok(Exit.isFailure(errExit));
  assert.deepEqual(Cause.findErrorOption(errExit.cause), Option.some("failed"));
  assert.deepEqual(recorded.pop(), { cause: plainError });

  const stringExit = await runPure(Effect.exit(runExternal(() => Promise.reject("raw-string"), () => "failed" as const)));

  assert.ok(Exit.isFailure(stringExit));
  assert.deepEqual(Cause.findErrorOption(stringExit.cause), Option.some("failed"));
  assert.deepEqual(recorded.pop(), { cause: { kind: "owner", cause: "raw-string" } });

  const objPayload = { code: "E_OBJ" };
  const objExit = await runPure(Effect.exit(runExternal(() => Promise.reject(objPayload), () => "failed" as const)));

  assert.ok(Exit.isFailure(objExit));
  assert.deepEqual(Cause.findErrorOption(objExit.cause), Option.some("failed"));
  assert.deepEqual(recorded.pop(), { cause: { kind: "owner", cause: objPayload } });

  const undefExit = await runPure(Effect.exit(runExternal(() => Promise.reject(undefined), () => "failed" as const)));

  assert.ok(Exit.isFailure(undefExit));
  assert.deepEqual(Cause.findErrorOption(undefExit.cause), Option.some("failed"));
  assert.deepEqual(recorded.pop(), { cause: { kind: "owner", cause: undefined } });

  const directLease = new LeaseLost("direct-lease");
  const directLeaseExit = await runPure(Effect.exit(runExternal(() => Promise.reject(directLease), () => "failed" as const)));

  assert.ok(Exit.isFailure(directLeaseExit));
  assert.equal(Cause.squash(directLeaseExit.cause), directLease);
  assert.equal(recorded.length, 0);

  const wrappedLease = new LeaseLost("wrapped-lease");

  const wrappedLeaseExit = await runPure(Effect.exit(
    runExternal(Effect.fail(new D1Failed({ operation: "test.lease", cause: wrappedLease })), () => "failed" as const),
  ));

  assert.ok(Exit.isFailure(wrappedLeaseExit));
  assert.equal(Cause.squash(wrappedLeaseExit.cause), wrappedLease);
  assert.equal(recorded.length, 0);

  const entered = Deferred.makeUnsafe<void>();
  const never = Deferred.makeUnsafe<void>();

  const interruptExit = await runPure(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runExternal(
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(never))),
      () => "failed" as const,
    ));

    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);

    return yield* Fiber.await(fiber);
  }));

  assert.ok(Exit.isFailure(interruptExit));
  assert.equal(Cause.hasInterruptsOnly(interruptExit.cause), true);
  assert.equal(recorded.length, 0);

  const decision = { outcome: "unavailable_evidence" as const };
  const outcome = failedAction(decision, { cause: { kind: "store", error: d1Error } });

  assert.equal(outcome.kind, "unavailable_evidence");
  assert.deepEqual(Object.keys(outcome).sort(), ["cause", "decision", "kind"]);
  assert.deepEqual(outcome.cause, { kind: "store", error: d1Error });
});
