import type { EditReceipt } from "../src/capabilities/event-edit-receipt.ts";
import { deferred } from "./away-fixture.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadEventObject } from "./event-object-fixture.ts";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { openFixture } from "./core/addon-fixture.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { eventTools } from "../src/agent-events.ts";
import { applicationDigest, applicationSignatures } from "../src/application-security.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  EventEditAccess,
  EventEditCommitUnknown,
  EventEditDenied,
  EventEditEvidenceUnavailable,
  EventEditOwner,
  EventEditRequest,
  eventEdit,
  type AuthorizedEventEdit,
  type EventEditApplyRequest,
  type EventEditChannel,
  type EventEditChannelRequest,
  type EventEditOwnerPort,
  type EventEditOwnerResult,
  type EventEditPeekRequest,
  type EventEditPrepareRequest,
  type EventEditRequestContext,
  type EventEditSnapshot,
  type EventEditTarget,
  type PreparedEventEdit,
} from "../src/capabilities/event-edit.ts";
import type {
  EditOperation as EventEditOperation,
} from "../src/capabilities/event-edit-receipt.ts";
import type { EventActor } from "../src/events-access.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import { dungeonOptions, decodeEventInput, decodeEventInputStripped, roleOptions, type EventChange, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { RAID_OFFICER_ONLY } from "../src/events-runs.ts";
import { EventStore, type EventEditCallOptions, type EventEditChange, type EventEditOperation as StoreEventEditOperation } from "../src/events-store.ts";
import { editGuildRun, handleEventApi, handleEventRequest, runEventEdit, type EventAppEnv, type EventEditEnv } from "../src/events.ts";
import { sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run as runEffect, type WithDb, runPrepared, projectCapability as projection, runCapability as run, runPure } from "./run-effect.ts";
import { effectTools } from "./bound-tools.ts";

const EVENT_ID = "0123456789abcdef";

const GUILD_ID = "200000000000000001";

const LFG_CHANNEL_ID = "300000000000000001";

const OFFICIAL_CHANNEL_ID = "300000000000000002";

const OPTIONAL_CHANNEL_ID = "300000000000000003";

const BOT_ID = "100000000000000001";

const OFFICER_ROLE_ID = "500000000000000001";

const REQUIRED_ROLE_ID = "500000000000000002";

const ORGANIZER_ID = "400000000000000001";

const OTHER_ID = "400000000000000002";

const OFFICER_ID = "400000000000000003";

const SECRET = "synthetic-form-secret-with-more-than-32-characters";

const T0 = "2026-12-16T18:00:00.000Z";

const T1 = "2026-12-16T18:05:00.000Z";

const T2 = "2026-12-16T18:06:00.000Z";

const SCHEDULED_AT = "2026-12-19T00:00:00.000Z";

const STARTS_AT = "2026-12-20T01:00:00.000Z";

const ENDS_AT = "2026-12-20T03:00:00.000Z";

const VIEW_PERMS = (1n << 10n) | (1n << 16n);

const POST_PERMS = VIEW_PERMS | (1n << 11n) | (1n << 14n);

const THREAD_PERMS = (1n << 34n) | (1n << 35n) | (1n << 38n);

function actorOf(memberId: string, canManage = false, roles: readonly string[] = canManage ? [OFFICER_ROLE_ID] : []): EventActor {
  return { memberId, displayName: `Member ${memberId.slice(-1)}`, roles, canManage, isOwner: false };
}

function baseSnapshot(overrides: Partial<EventEditSnapshot> = {}): EventEditSnapshot {
  return {
    id: EVENT_ID,
    version: 3,
    kind: "dungeon",
    status: "published",
    creatorId: ORGANIZER_ID,
    channelId: LFG_CHANNEL_ID,
    title: "Synthetic Dungeon",
    startsAt: STARTS_AT,
    unofficial: false,
    optional: false,
    publishAt: null,
    cardPosted: true,
    ...overrides,
  };
}

interface PureServiceOptions {
  readonly request?: EventEditRequestContext | undefined;
  readonly now?: string | undefined;
  readonly actor?: EventActor | undefined;
  readonly channel?: EventEditChannel | undefined;
  readonly event?: EventEditSnapshot | undefined;
  readonly authorize?: (() => Effect.Effect<AuthorizedEventEdit, EventEditDenied | EventEditEvidenceUnavailable>) | undefined;
  readonly peekOperation?: ((req: EventEditPeekRequest) => Effect.Effect<EventEditOwnerResult | null, EventEditEvidenceUnavailable>) | undefined;
  readonly omitPeekOperation?: boolean | undefined;
  readonly checkOfficialChannel?: ((req: EventEditChannelRequest) => Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable>) | undefined;
  readonly prepare?: ((req: EventEditPrepareRequest) => Effect.Effect<PreparedEventEdit, EventEditEvidenceUnavailable>) | undefined;
  readonly checkSettings?: ((req: EventEditTarget) => Effect.Effect<void, EventEditDenied | EventEditEvidenceUnavailable>) | undefined;
  readonly edit?: ((req: EventEditApplyRequest) => Effect.Effect<EventEditOwnerResult, EventEditCommitUnknown>) | undefined;
}

function buildPureServices(options: PureServiceOptions = {}) {
  const request: EventEditRequestContext = options.request ?? { source: "guild_run", mode: "run" };
  const now = options.now ?? T1;
  const actor = options.actor ?? actorOf(ORGANIZER_ID);
  const snapshot = options.event ?? baseSnapshot();
  const channel = options.channel ?? { id: snapshot.channelId };
  const counts = { authorize: 0, peek: 0, channel: 0, prepare: 0, settings: 0, edit: 0 };
  const calls: string[] = [];
  const peekCalls: EventEditPeekRequest[] = [];
  const channelCalls: EventEditChannelRequest[] = [];
  const editCalls: EventEditApplyRequest[] = [];

  const ownerBase: EventEditOwnerPort = {
    prepare: req => {
      counts.prepare++;
      calls.push("prepare");

      if (options.prepare !== undefined) return options.prepare(req);

      if (req.mode === "run") {
        return Effect.succeed({
          kind: "ready" as const,
          wanted: req.wanted,
          unofficial: req.unofficial,
          optional: req.optional,
          channelId: snapshot.channelId,
          publishAt: snapshot.publishAt,
        });
      }

      return Effect.succeed({
        kind: "ready" as const,
        wanted: snapshot.kind,
        unofficial: snapshot.unofficial,
        optional: snapshot.optional === true,
        channelId: snapshot.channelId,
        publishAt: snapshot.publishAt,
      });
    },
    edit: req => {
      counts.edit++;
      calls.push("edit");
      editCalls.push(req);

      if (options.edit !== undefined) return options.edit(req);

      return Effect.succeed({
        event: {
          ...snapshot,
          version: snapshot.version + 1,
          kind: req.wanted,
          unofficial: req.unofficial,
          optional: req.optional,
          publishAt: req.publishAt,
        },
      });
    },
  };

  const owner: EventEditOwnerPort = options.omitPeekOperation === true
    ? ownerBase
    : {
      ...ownerBase,
      peekOperation: req => {
        counts.peek++;
        calls.push("peekOperation");
        peekCalls.push(req);

        return options.peekOperation === undefined ? Effect.succeed(null) : options.peekOperation(req);
      },
    };

  const services = Context.make(EventEditRequest, request).pipe(
    Context.add(RequestTime, { now }),
    Context.add(EventEditAccess, {
      authorize: () => {
        counts.authorize++;
        calls.push("authorize");

        return options.authorize === undefined ? Effect.succeed({ actor, channel, event: snapshot }) : options.authorize();
      },
      checkOfficialChannel: req => {
        counts.channel++;
        calls.push("checkOfficialChannel");
        channelCalls.push(req);

        return options.checkOfficialChannel === undefined ? Effect.void : options.checkOfficialChannel(req);
      },
      checkSettings: req => {
        counts.settings++;
        calls.push("checkSettings");

        return options.checkSettings === undefined ? Effect.void : options.checkSettings(req);
      },
    }),
    Context.add(EventEditOwner, owner),
  );

  return { services, counts, calls, peekCalls, channelCalls, editCalls };
}

type SeedKind = "dungeon" | "raid" | "unofficial_raid" | "general";

interface FixtureOptions {
  readonly kind?: SeedKind | undefined;
  readonly creatorId?: string | undefined;
  readonly channelId?: string | undefined;
  readonly optional?: boolean | undefined;
  readonly publishAt?: string | null | undefined;
  readonly seriesId?: string | undefined;
  readonly cardPosted?: boolean | undefined;
  readonly requiredRoleIds?: readonly string[] | undefined;
  readonly includeRequiredRole?: boolean | undefined;
  readonly optionalRaidsChannelId?: string | undefined;
  readonly channelVisible?: boolean | undefined;
  readonly botCanPost?: boolean | undefined;
  readonly botCanManageThreads?: boolean | undefined;
  readonly officerCanManageChannel?: boolean | undefined;
  readonly memberStatus?: ReadonlyMap<string, 200 | 404 | 503> | undefined;
  readonly failRead?: (() => Error) | undefined;
  readonly failChannels?: ((call: number) => Error | undefined) | undefined;
  readonly failRoles?: ((call: number) => Error | undefined) | undefined;
  readonly failEdit?: (() => Error | undefined) | undefined;
  readonly failPeekEdit?: (() => Error | undefined) | undefined;
  readonly beforePeekEdit?: ((store: EventStore, operation: StoreEventEditOperation) => EventEditChange | null | undefined) | undefined;
  readonly omitPeekEditOperation?: boolean | undefined;
  readonly editResult?: (() => EventEditChange | undefined) | undefined;
  readonly failMoveCard?: (() => Error) | undefined;
  readonly commitBeforeEditThrow?: boolean | undefined;
  readonly beforeEdit?: ((store: EventStore) => void) | undefined;
}

function createFixture(options: FixtureOptions = {}) {
  const storeDb = new DatabaseSync(":memory:");
  const store = new EventStore(sqliteEventSql(storeDb));
  const { d1, database } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other', 'raider', '[]', ?)").run(OTHER_ID, T0);

  const channelId = options.channelId ?? (options.kind === "raid" ? OFFICIAL_CHANNEL_ID : LFG_CHANNEL_ID);
  const kind = options.kind ?? "dungeon";
  const creatorId = options.creatorId ?? ORGANIZER_ID;

  const raw = kind === "general"
    ? {
      kind: "general" as const,
      title: "Synthetic Gathering",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      timeZone: "UTC",
      channelId,
      status: "published" as const,
      publishAt: options.publishAt ?? null,
      createThread: true,
      options: [{ id: "attend", label: "Attend", capacity: 10 }],
      requiredRoleIds: options.requiredRoleIds ?? [],
    }
    : kind === "raid" || kind === "unofficial_raid"
      ? {
        kind: "raid" as const,
        title: kind === "raid" ? "Synthetic Raid" : "Synthetic Member Raid",
        startsAt: STARTS_AT,
        endsAt: ENDS_AT,
        timeZone: "UTC",
        channelId,
        status: "published" as const,
        capacity: 10,
        unofficial: kind === "unofficial_raid",
        optional: options.optional ?? false,
        publishAt: options.publishAt ?? null,
        createThread: true,
        reminderMinutes: [],
        options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
      }
      : {
        kind: "dungeon" as const,
        title: "Synthetic Dungeon",
        startsAt: STARTS_AT,
        endsAt: ENDS_AT,
        timeZone: "UTC",
        channelId,
        status: "published" as const,
        capacity: 5,
        createThread: true,
        reminderMinutes: [],
        options: dungeonOptions,
      };

  const created = store.create(EVENT_ID, decodeEventInput(raw), creatorId, T0, options.seriesId);

  assert.ok("event" in created, "synthetic event must be created");

  if (options.cardPosted === true) {
    storeDb.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${EVENT_ID}:card-posted`);
  }

  let readCount = 0;
  let peekEditCount = 0;
  let editCount = 0;
  let moveCount = 0;
  let channelCalls = 0;
  let rolesCalls = 0;
  const peekEditArgs: Array<{ readonly eventId: string; readonly operation: StoreEventEditOperation }> = [];
  const editArgs: Array<{ readonly input: EventInput; readonly version: number; readonly now: string; readonly options: EventEditCallOptions | undefined; readonly argCount: number }> = [];
  const moveTargets: string[] = [];

  const stubFor = (id: string): EventObjectStub => {
    const base: EventObjectStub = {
      create: async () => ({ error: "unsupported", status: 400 }),
      read: async () => {
        readCount++;

        if (options.failRead !== undefined) throw options.failRead();

        if (id !== EVENT_ID) return null;
        const snap = store.read();

        return snap === null ? null : { ...snap, cardPosted: options.cardPosted ?? snap.cardPosted === true };
      },
      signup: async () => ({ error: "unsupported", status: 400 }),
      edit: async (...args): Promise<EventEditChange> => {
        const [input, version, now, callOptions] = args;

        editCount++;
        editArgs.push({ input, version, now, options: callOptions, argCount: args.length });

        if (options.beforeEdit !== undefined) options.beforeEdit(store);

        const seeded = callOptions?.operation === undefined ? undefined : { editOperation: callOptions.operation };
        const editErr = options.failEdit?.();

        if (editErr !== undefined) {
          if (options.commitBeforeEditThrow === true) {
            const committed = store.edit(input, version, now, seeded);

            assert.ok("event" in committed, "commitBeforeEditThrow must commit first");
          }

          throw editErr;
        }

        const forced = options.editResult?.();

        if (forced !== undefined) return forced;

        return store.edit(input, version, now, seeded);
      },
      transition: async () => ({ error: "unsupported", status: 400 }),
      moveCard: async (target, now): Promise<EventChange> => {
        moveCount++;
        moveTargets.push(target);

        if (options.failMoveCard !== undefined) throw options.failMoveCard();
        store.moveChannel(target, now);
        const moved = store.read();

        return moved === null ? { error: "Event not found.", status: 404 } : { event: moved };
      },
      wake: async () => {},
    };

    if (options.omitPeekEditOperation !== true) {
      base.peekEditOperation = async (eventId, operation): Promise<EventEditChange | null> => {
        peekEditCount++;
        peekEditArgs.push({ eventId, operation });
        const peekErr = options.failPeekEdit?.();

        if (peekErr !== undefined) throw peekErr;
        const override = options.beforePeekEdit?.(store, operation);

        if (override !== undefined) return override;

        return id === EVENT_ID ? store.peekEditOperation(operation, eventId) : null;
      };
    }

    return base;
  };

  const objects: EventNamespace = { getByName: stubFor };

  const visible = options.channelVisible !== false;
  const botPost = options.botCanPost !== false;
  const botThreads = options.botCanManageThreads !== false;
  const officerManage = options.officerCanManageChannel !== false;
  const everyonePerms = visible ? VIEW_PERMS : 0n;
  const officerPerms = officerManage ? POST_PERMS : VIEW_PERMS;
  const botPerms = (botPost ? POST_PERMS : VIEW_PERMS) | (botThreads ? THREAD_PERMS : 0n);

  const transport: typeof fetch = async target => {
    const url = new URL(target instanceof Request ? target.url : target.toString());
    const path = url.pathname.replace(/^\/api\/v10/u, "");

    if (path === `/guilds/${GUILD_ID}`) {
      return Response.json({ id: GUILD_ID, owner_id: "900000000000000001" });
    }

    if (path === "/users/@me") {
      return Response.json({ id: BOT_ID });
    }

    if (path === `/guilds/${GUILD_ID}/members/${BOT_ID}`) {
      return Response.json({ user: { id: BOT_ID }, roles: [] });
    }

    if (path.startsWith(`/guilds/${GUILD_ID}/members/`)) {
      const memberId = path.split("/").at(-1) ?? "";
      const status = options.memberStatus?.get(memberId) ?? 200;

      if (status !== 200) return Response.json({ message: "status" }, { status });

      return Response.json({
        user: { id: memberId, username: `user_${memberId.slice(-1)}` },
        roles: memberId === OFFICER_ID ? [OFFICER_ROLE_ID] : [],
      });
    }

    if (path === `/guilds/${GUILD_ID}/roles`) {
      rolesCalls++;
      const err = options.failRoles?.(rolesCalls);

      if (err !== undefined) throw err;

      const roles = [
        { id: GUILD_ID, name: "@everyone", permissions: everyonePerms.toString(), position: 0, managed: false },
        { id: OFFICER_ROLE_ID, name: "Officer", permissions: officerPerms.toString(), position: 2, managed: false },
      ];

      if (options.includeRequiredRole === true) {
        roles.push({ id: REQUIRED_ROLE_ID, name: "Verified", permissions: "0", position: 1, managed: false });
      }

      return Response.json(roles);
    }

    if (path === `/guilds/${GUILD_ID}/channels`) {
      channelCalls++;
      const err = options.failChannels?.(channelCalls);

      if (err !== undefined) throw err;

      const makeChannel = (id: string, name: string) => ({
        id,
        guild_id: GUILD_ID,
        name,
        type: 0,
        permission_overwrites: [
          { id: BOT_ID, type: 1, allow: botPerms.toString(), deny: (botPost ? 0n : POST_PERMS & ~VIEW_PERMS).toString() },
        ],
      });

      return Response.json([
        makeChannel(LFG_CHANNEL_ID, "lfg"),
        makeChannel(OFFICIAL_CHANNEL_ID, "official-raids"),
        makeChannel(OPTIONAL_CHANNEL_ID, "optional-raids"),
      ]);
    }

    return Response.json({ message: `unexpected ${path}` }, { status: 404 });
  };

  const baseEnv: WithDb<EventAppEnv> = {
    DB: d1,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_ACTIVITY_MODE: "configured",
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE_ID }),
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: OFFICIAL_CHANNEL_ID,
    EVENT_OBJECT: objects,
    ASSETS: { fetch: async () => new Response("unused") },
  };

  const env: WithDb<EventAppEnv> = options.optionalRaidsChannelId === undefined
    ? baseEnv
    : { ...baseEnv, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: options.optionalRaidsChannelId };

  return {
    env,
    objects,
    transport,
    store,
    d1,
    database,
    current: (): GuildEvent => {
      const snap = store.read();

      assert.ok(snap !== null, "event must exist");

      return snap;
    },
    counts: () => ({ readCount, peekEditCount, editCount, moveCount, channelCalls }),
    peekEditArgs,
    editArgs,
    moveTargets,
    close: () => {
      storeDb.close();
      database.close();
    },
  };
}

test("event-edit capability stays independent of bot adapters and runtime bindings", () => {
  const source = readFileSync(new URL("../src/capabilities/event-edit.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0, "capability module must declare imports");

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `capability must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:") && !specifier.startsWith("@sentry/"), `capability must stay runtime-independent: ${specifier}`);
  }

  const eventsSource = readFileSync(new URL("../src/events.ts", import.meta.url), "utf8");
  const editCalls = Array.from(eventsSource.matchAll(/\bstub\.edit\(/gu));

  assert.equal(editCalls.length, 1, "events.ts must keep one stub.edit writer dispatch");
});

test("eventEdit rejects invalid input, excess fields, and contradictory postNow before calling authorize", async () => {
  const invalidInputs: readonly Schema.Json[] = [
    {},
    { eventId: EVENT_ID },
    { version: 1 },
    { eventId: "not-hex", version: 1 },
    { eventId: EVENT_ID.toUpperCase(), version: 1 },
    { eventId: EVENT_ID, version: 0 },
    { eventId: EVENT_ID, version: 1.5 },
    { eventId: EVENT_ID, version: 1, title: "   " },
    { eventId: EVENT_ID, version: 1, raidSize: 9 },
    { eventId: EVENT_ID, version: 1, groupLimit: 0 },
    { eventId: EVENT_ID, version: 1, roles: [] },
    { eventId: EVENT_ID, version: 1, extra: true },
    { eventId: EVENT_ID, version: 1, memberId: OFFICER_ID },
    { eventId: EVENT_ID, version: 1, source: "guild_run" },
    { eventId: EVENT_ID, version: 1, now: T1 },
    { eventId: EVENT_ID, version: 1, canManage: true },
  ];

  for (const payload of invalidInputs) {
    const ctx = buildPureServices();
    const result = await run(eventEdit, payload, ctx.services);

    assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput, `expected InvalidInput for ${JSON.stringify(payload)}`);
    assert.equal(ctx.counts.authorize, 0);
    assert.equal(ctx.counts.edit, 0);
  }

  const contradictory = buildPureServices();
  const both = await run(eventEdit, { eventId: EVENT_ID, version: 1, postNow: true, postTime: "10:00" }, contradictory.services);

  assert.ok(Result.isFailure(both) && !(both.failure instanceof InvalidInput));
  assert.deepEqual(both.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "guild_run",
    reason: "invalid",
    status: 400,
    message: "Give postNow, or a post date and time, not both.",
  });
  assert.equal(contradictory.counts.authorize, 0);
});

test("eventEdit enforces domain rules, ordering, unchanged retries, failure separation, projection, and adapter defects", async () => {
  const cases: readonly (readonly [string, PureServiceOptions, Schema.Json, number, string])[] = [
    ["cancelled", { event: baseSnapshot({ status: "cancelled" }) }, { eventId: EVENT_ID, version: 3, title: "New" }, 409, "This run is cancelled. Post a new one instead."],
    ["started", { event: baseSnapshot({ startsAt: T1 }) }, { eventId: EVENT_ID, version: 3, title: "New" }, 409, "This run has already started, so it cannot change."],
    ["official on non-raid", {}, { eventId: EVENT_ID, version: 3, official: true }, 400, "Only a raid can be official or a member raid group."],
    ["official by member", { actor: actorOf(ORGANIZER_ID, false) }, { eventId: EVENT_ID, version: 3, kind: "raid", official: true, raidSize: 10 }, 403, "Only a current officer can make a raid official."],
    ["optional on dungeon", {}, { eventId: EVENT_ID, version: 3, optional: true }, 400, "Only an official raid can be an optional run."],
    ["general kind change", { actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ kind: "general" }) }, { eventId: EVENT_ID, version: 3, kind: "dungeon" }, 400, "A guild event cannot change to another kind. Post a new run instead."],
    ["official raid kind change", { actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ kind: "raid", unofficial: false }) }, { eventId: EVENT_ID, version: 3, kind: "dungeon" }, 400, "An official raid keeps its roster, attendance and loot, so it cannot change to another kind. An officer can make it unofficial first, or post a new run."],
    ["member to general", { actor: actorOf(ORGANIZER_ID, false) }, { eventId: EVENT_ID, version: 3, kind: "event" }, 403, "Only a current officer can change a run to a guild event."],
    ["weekly raid unofficial", { actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ kind: "raid", unofficial: false, seriesId: "abcdef0123456789" }) }, { eventId: EVENT_ID, version: 3, official: false }, 409, "This raid repeats every week. Stop the weekly repeat first, then make it a member raid group."],
    ["unposted raid unofficial", { actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ kind: "raid", unofficial: false, publishAt: "2026-12-18T01:00:00.000Z", cardPosted: false }) }, { eventId: EVENT_ID, version: 3, official: false }, 409, "This raid still waits for its post time. Post it first or drop the post time, then make it a member raid group."],
    ["dungeon capacity", {}, { eventId: EVENT_ID, version: 3, groupLimit: 4 }, 400, "Dungeon runs always have five places: one tank, one healer and three DPS."],
    ["raid capacity", { event: baseSnapshot({ kind: "raid", unofficial: true }) }, { eventId: EVENT_ID, version: 3, groupLimit: 12 }, 400, "Change a raid with its size (10 to 40) and its tank, healer and DPS places."],
    ["roles on dungeon", {}, { eventId: EVENT_ID, version: 3, roles: [{ label: "All", capacity: null }] }, 400, "Dungeon, battleground and raid runs have fixed roles. Only guild events have custom roles."],
    ["raidSize on dungeon", {}, { eventId: EVENT_ID, version: 3, raidSize: 10 }, 400, "Only a raid has a raid size and raid role places."],
    ["postNow on dungeon", {}, { eventId: EVENT_ID, version: 3, postNow: true }, 400, "Only a raid or a guild event can have a post time. A dungeon or battleground card is posted at once."],
    ["postDate on unofficial raid", { event: baseSnapshot({ kind: "raid", unofficial: true }) }, { eventId: EVENT_ID, version: 3, postDate: "2026-12-18" }, 400, "A member raid group posts at once, so it has no post time."],
    ["postNow on official raid", { actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ kind: "raid", unofficial: false }) }, { eventId: EVENT_ID, version: 3, postNow: true }, 400, "An officer must confirm the roster. It posts 48 hours before the raid or immediately after a late confirmation."],
  ];

  for (const [label, opts, payload, status, message] of cases) {
    const ctx = buildPureServices(opts);
    const result = await run(eventEdit, payload, ctx.services);

    assert.ok(Result.isFailure(result) && !(result.failure instanceof InvalidInput) && result.failure.outcome === "refused", label);
    assert.equal(result.failure.status, status, label);
    assert.equal(result.failure.message, message, label);
    assert.equal(ctx.counts.edit, 0, label);
  }

  const orderCtx = buildPureServices({
    actor: actorOf(OFFICER_ID, true),
    event: baseSnapshot({ kind: "raid", unofficial: true }),
    checkOfficialChannel: () => Effect.fail(new EventEditDenied({ status: 409, reason: "conflict", message: "Wrong channel." })),
  });

  const ordered = await run(eventEdit, { eventId: EVENT_ID, version: 3, official: true, postNow: true }, orderCtx.services);

  assert.ok(Result.isFailure(ordered) && !(ordered.failure instanceof InvalidInput) && ordered.failure.outcome === "refused");
  assert.equal(ordered.failure.status, 409);
  assert.equal(orderCtx.counts.channel, 1);

  const unofficialPostNow = buildPureServices({
    event: baseSnapshot({ kind: "raid", unofficial: true }),
    prepare: () => Effect.succeed({ kind: "unchanged" }),
  });

  const unchanged = await run(eventEdit, { eventId: EVENT_ID, version: 1, postNow: true }, unofficialPostNow.services);

  assert.ok(Result.isSuccess(unchanged));
  assert.equal(unchanged.success.outcome, "unchanged");
  assert.equal(unchanged.success.version, 3);
  assert.equal(unofficialPostNow.counts.settings, 0);
  assert.equal(unofficialPostNow.counts.edit, 0);

  const unavailableCtx = buildPureServices({
    checkSettings: () => Effect.fail(new EventEditEvidenceUnavailable({ reason: "settings", message: "Settings outage." })),
  });

  const unavailable = await run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, unavailableCtx.services);

  assert.ok(Result.isFailure(unavailable) && !(unavailable.failure instanceof InvalidInput));
  assert.equal(unavailable.failure.outcome, "unavailable_evidence");
  assert.equal(unavailableCtx.counts.edit, 0);

  const unknownCtx = buildPureServices({
    edit: () => Effect.fail(new EventEditCommitUnknown({ message: "The edit could not be confirmed." })),
  });

  const unknown = await run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, unknownCtx.services);

  assert.ok(Result.isFailure(unknown) && !(unknown.failure instanceof InvalidInput));
  assert.equal(unknown.failure.outcome, "unknown_commit");

  const staleCtx = buildPureServices({
    edit: () => Effect.succeed({ error: "This event changed. Reload it before saving.", status: 409 }),
  });

  const projected = await projection(eventEdit)({ eventId: EVENT_ID, version: 2, title: "X" }, staleCtx.services);

  assert.ok(Result.isSuccess(projected));
  assert.deepEqual(projected.success.value, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "guild_run",
    reason: "stale",
    status: 409,
    message: "This event changed. Reload it before saving.",
  });

  const goneCtx = buildPureServices({
    edit: () => Effect.succeed({ error: "Deleted.", status: 410 }),
  });

  const gone = await run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, goneCtx.services);

  assert.ok(Result.isFailure(gone) && !(gone.failure instanceof InvalidInput) && gone.failure.outcome === "refused");
  assert.equal(gone.failure.reason, "gone");

  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({ now: "bad" }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({ actor: actorOf("   ") }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({ event: baseSnapshot({ id: "fedcba9876543210" }) }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({ event: baseSnapshot({ startsAt: "bad" }) }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({ edit: () => Effect.succeed({ event: baseSnapshot({ id: "fedcba9876543210" }) }) }).services));
});

test("runEventEdit and editGuildRun verify bindings, membership, managedRun access, settings, retries, races, moveCard, and faults", async t => {
  const base = createFixture({
    kind: "dungeon",
    memberStatus: new Map([[OTHER_ID, 404], [OFFICER_ID, 503]]),
  });

  t.after(() => base.close());

  const { EVENT_OBJECT: _noObj, ...missingObjects } = base.env;
  const noObjRes = await runEffect(missingObjects, runEventEdit(missingObjects, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: EVENT_ID, version: 1, change: { title: "New" }, source: "guild_run", now: T1 }));

  assert.equal(noObjRes.kind, "unavailable_evidence");
  const emptySecret: WithDb<EventEditEnv> = { ...base.env, FORM_SECRET: "" };
  const noSecretRes = await runEffect(emptySecret, runEventEdit(emptySecret, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, eventId: EVENT_ID, version: 1, change: { title: "New" }, source: "guild_run", now: T1 }));

  assert.equal(noSecretRes.kind, "unavailable_evidence");
  assert.equal(base.counts().readCount, 0);

  const leftMember = await runEffect(base.env, runEventEdit(base.env, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: OTHER_ID, eventId: EVENT_ID, version: 1, change: { title: "New" }, source: "guild_run", now: T1 }));

  assert.equal(leftMember.kind, "refused");
  assert.equal(leftMember.decision.status, 403);
  const memberOutage = await runEffect(base.env, runEventEdit(base.env, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, eventId: EVENT_ID, version: 1, change: { title: "New" }, source: "guild_run", now: T1 }));

  assert.equal(memberOutage.kind, "unavailable_evidence");
  await assert.rejects(runEffect(base.env, runEventEdit(base.env, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(OTHER_ID), eventId: EVENT_ID, version: 1, change: { title: "New" }, source: "guild_run", now: T1 })));

  const badId = await runEffect(base.env, editGuildRun(base.env, base.objects, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), "bad-id", { title: "New" }, 1, T1));

  assert.ok("error" in badId && badId.status === 400);
  assert.equal(base.counts().readCount, 0);

  const edited = await runEffect(base.env, runEventEdit(base.env, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, change: { title: "Speed Run", description: "Bring food" }, source: "guild_run", now: T1 }));

  assert.equal(edited.kind, "applied");
  assert.equal(edited.decision.outcome, "edited");
  assert.equal(edited.event.version, 2);

  const retry = await runEffect(base.env, runEventEdit(base.env, withDiscordGlobalLimit(base.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, change: { title: "Speed Run", description: "Bring food" }, source: "guild_run", now: T1 }));

  assert.equal(retry.kind, "applied");
  assert.equal(retry.decision.outcome, "unchanged");
  assert.equal(retry.event.version, 2);
  assert.equal(base.counts().editCount, 1);

  const hidden = createFixture({ channelVisible: false });

  t.after(() => hidden.close());
  assert.deepEqual(await runEffect(hidden.env, editGuildRun(hidden.env, hidden.objects, withDiscordGlobalLimit(hidden.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), EVENT_ID, { title: "X" }, 1, T1)), { error: "Event not found.", status: 404 });

  const raid = createFixture({ kind: "raid", creatorId: ORGANIZER_ID, cardPosted: true });

  t.after(() => raid.close());
  assert.deepEqual(await runEffect(raid.env, editGuildRun(raid.env, raid.objects, withDiscordGlobalLimit(raid.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), EVENT_ID, { title: "X" }, 1, T1)), { error: RAID_OFFICER_ONLY, status: 403 });

  const postedNoBot = createFixture({ cardPosted: true, botCanPost: false });

  t.after(() => postedNoBot.close());
  assert.deepEqual(await runEffect(postedNoBot.env, editGuildRun(postedNoBot.env, postedNoBot.objects, withDiscordGlobalLimit(postedNoBot.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), EVENT_ID, { title: "X" }, 1, T1)), { error: "You cannot manage this event channel.", status: 403 });

  const unpostedNoBot = createFixture({ cardPosted: false, botCanPost: false });

  t.after(() => unpostedNoBot.close());
  const unpostedOk = await runEffect(unpostedNoBot.env, editGuildRun(unpostedNoBot.env, unpostedNoBot.objects, withDiscordGlobalLimit(unpostedNoBot.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), EVENT_ID, { title: "Allowed" }, 1, T1));

  assert.ok("event" in unpostedOk && unpostedOk.event.title === "Allowed");

  const missingRole = createFixture({ kind: "general", requiredRoleIds: [REQUIRED_ROLE_ID], includeRequiredRole: false });

  t.after(() => missingRole.close());
  const roleRefused = await runEffect(missingRole.env, runEventEdit(missingRole.env, withDiscordGlobalLimit(missingRole.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { title: "Updated" }, source: "guild_run", now: T1 }));

  assert.equal(roleRefused.kind, "refused");
  assert.equal(roleRefused.decision.status, 400);
  assert.equal(roleRefused.decision.reason, "invalid");
  assert.equal(missingRole.counts().editCount, 0);

  const noThreads = createFixture({ kind: "general", botCanManageThreads: false });

  t.after(() => noThreads.close());
  const threadRefused = await runEffect(noThreads.env, runEventEdit(noThreads.env, withDiscordGlobalLimit(noThreads.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { title: "Updated" }, source: "guild_run", now: T1 }));

  assert.equal(threadRefused.kind, "refused");
  assert.equal(threadRefused.decision.status, 403);
  assert.equal(noThreads.counts().editCount, 0);

  const wrongChan = createFixture({ kind: "unofficial_raid", channelId: LFG_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID });

  t.after(() => wrongChan.close());
  const wrongChanRes = await runEffect(wrongChan.env, editGuildRun(wrongChan.env, wrongChan.objects, withDiscordGlobalLimit(wrongChan.transport, createDiscordGlobalLimit()), actorOf(OFFICER_ID, true), EVENT_ID, { official: true }, 1, T1));

  assert.ok("error" in wrongChanRes && wrongChanRes.status === 409);

  const chanOutageErr = new Error("discord channels down");

  const chanOutage = createFixture({
    kind: "unofficial_raid",
    channelId: OFFICIAL_CHANNEL_ID,
    failChannels: call => (call >= 3 ? chanOutageErr : undefined),
  });

  t.after(() => chanOutage.close());
  const chanOutageRes = await runEffect(chanOutage.env, runEventEdit(chanOutage.env, withDiscordGlobalLimit(chanOutage.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { official: true }, source: "guild_run", now: T1 }));

  assert.equal(chanOutageRes.kind, "unavailable_evidence");
  assert.equal(chanOutageRes.cause, chanOutageErr);
  assert.equal(chanOutage.counts().editCount, 0);

  const promoteOk = createFixture({ kind: "unofficial_raid", channelId: OPTIONAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID });

  t.after(() => promoteOk.close());
  const promoted = await runEffect(promoteOk.env, editGuildRun(promoteOk.env, promoteOk.objects, withDiscordGlobalLimit(promoteOk.transport, createDiscordGlobalLimit()), actorOf(OFFICER_ID, true), EVENT_ID, { official: true, optional: true }, 1, T1));

  assert.ok("event" in promoted && !promoted.event.unofficial && promoted.event.optional === true);

  const moveFixture = createFixture({ kind: "raid", channelId: OFFICIAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: true });

  t.after(() => moveFixture.close());
  const moved = await runEffect(moveFixture.env, runEventEdit(moveFixture.env, withDiscordGlobalLimit(moveFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { optional: true }, source: "guild_run", now: T1 }));

  assert.equal(moved.kind, "applied");
  assert.deepEqual(moveFixture.moveTargets, [OPTIONAL_CHANNEL_ID]);
  assert.equal(moved.event.channelId, OPTIONAL_CHANNEL_ID);
  assert.equal(moved.event.version, 3);
  assert.equal(moved.decision.version, 3);

  const moveFailFixture = createFixture({ kind: "raid", channelId: OFFICIAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: true, failMoveCard: () => new Error("move failed") });

  t.after(() => moveFailFixture.close());
  const movedFailed = await runEffect(moveFailFixture.env, runEventEdit(moveFailFixture.env, withDiscordGlobalLimit(moveFailFixture.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { optional: true }, source: "guild_run", now: T1 }));

  assert.equal(movedFailed.kind, "applied");
  assert.equal(movedFailed.event.optional, true);
  assert.equal(movedFailed.event.version, 2);

  const race = createFixture({
    beforeEdit: store => {
      store.moveChannel(OPTIONAL_CHANNEL_ID, T1);
    },
  });

  t.after(() => race.close());
  const raceRes = await runEffect(race.env, runEventEdit(race.env, withDiscordGlobalLimit(race.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, change: { title: "Stale Write" }, source: "guild_run", now: T1 }));

  assert.equal(raceRes.kind, "refused");
  assert.equal(raceRes.decision.reason, "stale");
  assert.equal(raceRes.decision.status, 409);
  assert.equal(race.current().title, "Synthetic Dungeon");

  const droppedErr = new Error("dropped edit reply");
  const dropped = createFixture({ failEdit: () => droppedErr, commitBeforeEditThrow: true });

  t.after(() => dropped.close());
  const droppedRes = await runEffect(dropped.env, runEventEdit(dropped.env, withDiscordGlobalLimit(dropped.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, change: { title: "Committed" }, source: "guild_run", now: T1 }));

  assert.equal(droppedRes.kind, "unknown_commit");
  assert.equal(droppedRes.cause, droppedErr);
  assert.equal(dropped.current().title, "Committed");

  const droppedDirect = createFixture({ failEdit: () => droppedErr });

  t.after(() => droppedDirect.close());
  await assert.rejects(runEffect(droppedDirect.env, editGuildRun(droppedDirect.env, droppedDirect.objects, withDiscordGlobalLimit(droppedDirect.transport, createDiscordGlobalLimit()), actorOf(ORGANIZER_ID), EVENT_ID, { title: "X" }, 1, T1)), err => err === droppedErr);

  const readErr = new Error("read failed");
  const readFault = createFixture({ failRead: () => readErr });

  t.after(() => readFault.close());
  const readFaultRes = await runEffect(readFault.env, runEventEdit(readFault.env, withDiscordGlobalLimit(readFault.transport, createDiscordGlobalLimit()), { memberId: ORGANIZER_ID, verifiedMember: actorOf(ORGANIZER_ID), eventId: EVENT_ID, version: 1, change: { title: "X" }, source: "guild_run", now: T1 }));

  assert.equal(readFaultRes.kind, "unavailable_evidence");
  assert.equal(readFaultRes.cause, readErr);

  const settingsErr = new Error("settings roles down");
  const settingsFault = createFixture({ kind: "general", requiredRoleIds: [REQUIRED_ROLE_ID], failRoles: call => (call >= 3 ? settingsErr : undefined) });

  t.after(() => settingsFault.close());
  const settingsFaultRes = await runEffect(settingsFault.env, runEventEdit(settingsFault.env, withDiscordGlobalLimit(settingsFault.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { title: "X" }, source: "guild_run", now: T1 }));

  assert.equal(settingsFaultRes.kind, "unavailable_evidence");
  assert.equal(settingsFaultRes.cause, settingsErr);
  assert.equal(settingsFault.counts().editCount, 0);

  const leaseErr = new LeaseLost("lease lost");

  for (const cfg of [
    { failRead: () => leaseErr },
    { failChannels: () => leaseErr },
    { kind: "general" as const, requiredRoleIds: [REQUIRED_ROLE_ID], failRoles: (call: number) => (call >= 3 ? leaseErr : undefined) },
    { failEdit: () => leaseErr },
  ]) {
    const lf = createFixture(cfg);

    t.after(() => lf.close());
    await assert.rejects(runEffect(lf.env, runEventEdit(lf.env, withDiscordGlobalLimit(lf.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: EVENT_ID, version: 1, change: { title: "X" }, source: "guild_run", now: T1 })), err => err === leaseErr);
  }
});

test("eventEdit enforces website and Activity details/settings modes, authority, followRaidChannel, and drift invariants", async () => {
  for (const source of ["website", "activity"] as const) {
    for (const mode of ["details", "settings"] as const) {
      const stray = buildPureServices({ request: { source, mode } });
      const strayRes = await run(eventEdit, { eventId: EVENT_ID, version: 3, title: "Smuggled" }, stray.services);

      assert.ok(Result.isFailure(strayRes) && !(strayRes.failure instanceof InvalidInput));
      assert.equal(strayRes.failure.outcome, "refused");
      assert.equal(strayRes.failure.status, 400);
      assert.equal(strayRes.failure.source, source);
      assert.equal(stray.counts.authorize, 0);

      const cancelled = buildPureServices({ request: { source, mode }, actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ status: "cancelled" }) });
      const cancelledRes = await run(eventEdit, { eventId: EVENT_ID, version: 3 }, cancelled.services);

      assert.ok(Result.isFailure(cancelledRes) && !(cancelledRes.failure instanceof InvalidInput) && cancelledRes.failure.outcome === "refused");
      assert.equal(cancelledRes.failure.status, 409);
      assert.equal(cancelled.counts.prepare, 0);
      assert.equal(cancelled.counts.edit, 0);

      const started = buildPureServices({ request: { source, mode }, actor: actorOf(OFFICER_ID, true), event: baseSnapshot({ startsAt: T1 }) });
      const startedRes = await run(eventEdit, { eventId: EVENT_ID, version: 3 }, started.services);

      assert.ok(Result.isFailure(startedRes) && !(startedRes.failure instanceof InvalidInput) && startedRes.failure.outcome === "refused");
      assert.equal(startedRes.failure.status, 409);
      assert.equal(started.counts.prepare, 0);
      assert.equal(started.counts.edit, 0);

      const unchanged = buildPureServices({
        request: { source, mode },
        actor: actorOf(OFFICER_ID, true),
        prepare: () => Effect.succeed({ kind: "unchanged" }),
      });

      const unchangedRes = await run(eventEdit, { eventId: EVENT_ID, version: 1 }, unchanged.services);

      assert.ok(Result.isSuccess(unchangedRes));
      assert.equal(unchangedRes.success.outcome, "unchanged");
      assert.equal(unchangedRes.success.source, source);
      assert.equal(unchangedRes.success.version, 3);
      assert.equal(unchanged.counts.settings, 0);
      assert.equal(unchanged.counts.edit, 0);

      const ok = buildPureServices({ request: { source, mode }, actor: actorOf(OFFICER_ID, true) });
      const okRes = await run(eventEdit, { eventId: EVENT_ID, version: 3 }, ok.services);

      assert.ok(Result.isSuccess(okRes));
      assert.equal(okRes.success.source, source);
      assert.equal(ok.editCalls.length, 1);
      assert.equal(ok.editCalls[0]?.followRaidChannel, mode === "details");
    }
  }

  const runOk = buildPureServices();

  assert.ok(Result.isSuccess(await run(eventEdit, { eventId: EVENT_ID, version: 3, title: "Updated" }, runOk.services)));
  assert.equal(runOk.editCalls[0]?.followRaidChannel, true);

  const authCases: readonly (readonly [string, PureServiceOptions, string])[] = [
    ["organizer on settings", { request: { source: "website", mode: "settings" }, actor: actorOf(ORGANIZER_ID, false) }, "Only a current officer can manage event settings."],
    ["other member on settings", { request: { source: "activity", mode: "settings" }, actor: actorOf(OTHER_ID, false) }, "Only the run organizer or a current officer can change this run."],
    ["member on official raid settings", { request: { source: "website", mode: "settings" }, actor: actorOf(ORGANIZER_ID, false), event: baseSnapshot({ kind: "raid", unofficial: false }) }, RAID_OFFICER_ONLY],
    ["other member on details", { request: { source: "website", mode: "details" }, actor: actorOf(OTHER_ID, false) }, "Only the run organizer or a current officer can change this run."],
    ["member on general details", { request: { source: "activity", mode: "details" }, actor: actorOf(ORGANIZER_ID, false), event: baseSnapshot({ kind: "general" }) }, "Only a current officer can manage event settings."],
    ["member on general run", { request: { source: "guild_run", mode: "run" }, actor: actorOf(ORGANIZER_ID, false), event: baseSnapshot({ kind: "general" }) }, "Only a current officer can change this event."],
  ];

  for (const [label, opts, message] of authCases) {
    const ctx = buildPureServices(opts);
    const res = await run(eventEdit, { eventId: EVENT_ID, version: 3 }, ctx.services);

    assert.ok(Result.isFailure(res) && !(res.failure instanceof InvalidInput) && res.failure.outcome === "refused", label);
    assert.equal(res.failure.status, 403, label);
    assert.equal(res.failure.reason, "not_allowed", label);
    assert.equal(res.failure.message, message, label);
    assert.equal(ctx.counts.prepare, 0, label);
    assert.equal(ctx.counts.edit, 0, label);
  }

  const lockedBase = baseSnapshot({ kind: "raid", unofficial: false, channelId: OFFICIAL_CHANNEL_ID });

  for (const drift of [
    { wanted: "general" as const, unofficial: false, optional: false, channelId: OFFICIAL_CHANNEL_ID },
    { wanted: "raid" as const, unofficial: true, optional: false, channelId: OFFICIAL_CHANNEL_ID },
    { wanted: "raid" as const, unofficial: false, optional: false, channelId: OPTIONAL_CHANNEL_ID },
  ]) {
    const ctx = buildPureServices({
      request: { source: "website", mode: "settings" },
      actor: actorOf(OFFICER_ID, true),
      event: lockedBase,
      prepare: () => Effect.succeed({ kind: "ready", ...drift, publishAt: null }),
    });

    const res = await run(eventEdit, { eventId: EVENT_ID, version: 3 }, ctx.services);

    assert.ok(Result.isFailure(res) && !(res.failure instanceof InvalidInput) && res.failure.outcome === "refused");
    assert.equal(res.failure.status, 400);
    assert.equal(res.failure.message, "The event kind and channel cannot change.");
    assert.equal(ctx.counts.settings, 0);
    assert.equal(ctx.counts.edit, 0);
  }

  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3 }, buildPureServices({ channel: { id: OPTIONAL_CHANNEL_ID } }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3 }, buildPureServices({
    request: { source: "website", mode: "details" },
    prepare: () => Effect.succeed({ kind: "ready", wanted: "general", unofficial: false, optional: false, channelId: LFG_CHANNEL_ID, publishAt: null }),
  }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3 }, buildPureServices({
    request: { source: "website", mode: "settings" },
    actor: actorOf(OFFICER_ID, true),
    prepare: () => Effect.succeed({ kind: "ready", wanted: "dungeon", unofficial: false, optional: true, channelId: LFG_CHANNEL_ID, publishAt: null }),
  }).services));
  await assert.rejects(run(eventEdit, { eventId: EVENT_ID, version: 3, title: "X" }, buildPureServices({
    prepare: () => Effect.succeed({ kind: "ready", wanted: "dungeon", unofficial: false, optional: false, channelId: OPTIONAL_CHANNEL_ID, publishAt: null }),
  }).services));
});

const patchErrorSchema = Schema.Struct({ error: Schema.String });

const patchEventSchema = Schema.Struct({
  id: Schema.String,
  version: Schema.Finite,
  kind: Schema.String,
  channelId: Schema.String,
  title: Schema.String,
  description: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  timeZone: Schema.String,
  capacity: Schema.NullOr(Schema.Finite),
  reminderMinutes: Schema.Array(Schema.Finite),
  reminderMessage: Schema.String,
  publishAt: Schema.NullOr(Schema.String),
  signupClosesAt: Schema.NullOr(Schema.String),
  createThread: Schema.Boolean,
  autoDelete: Schema.Boolean,
  unofficial: Schema.Boolean,
  optional: Schema.optional(Schema.Boolean),
  requiredRoleIds: Schema.Array(Schema.String),
  attendeeRole: Schema.Struct({ mode: Schema.String }),
  repeat: Schema.NullOr(Schema.Struct({ frequency: Schema.String, interval: Schema.Finite, count: Schema.Finite })),
  options: Schema.Array(Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    capacity: Schema.NullOr(Schema.Finite),
    emoji: Schema.NullOr(Schema.String),
    requiredRoleIds: Schema.Array(Schema.String),
    reminders: Schema.Boolean,
  })),
});

async function makeSurfacePatch(fixture: Pick<ReturnType<typeof createFixture>, "database" | "env" | "transport">, surface: "website" | "activity", memberId: string, now = T1) {
  const token = (surface === "website" ? "a" : "b").repeat(32);
  const expiresAt = "2026-12-30T00:00:00.000Z";
  const digest = await applicationDigest(token);

  if (surface === "website") {
    fixture.database.prepare("INSERT OR REPLACE INTO event_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(digest, memberId, expiresAt);
    const csrf = await applicationSignatures(SECRET).sign("csrf", `events:${token}`);

    return async (apiPath: string, payload: Schema.Json, at = now) => {
      const response = await runEffect(fixture.env, handleEventRequest(new Request(`https://tiger.test/events/api/${apiPath}`, {
        method: "PATCH",
        headers: {
          Cookie: `tt_event_session=${token}`,
          Origin: "https://tiger.test",
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }), fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), () => new Date(at)));

      assert.ok(response !== null, "website PATCH must be handled");

      return response;
    };
  }

  fixture.database.prepare("INSERT OR REPLACE INTO event_activity_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)").run(digest, memberId, expiresAt);
  const csrf = await applicationSignatures(SECRET).sign("activity-csrf", token);

  return async (apiPath: string, payload: Schema.Json, at = now) => {
    const response = await runPrepared(fixture.env, prepareActivityRequest(new Request(`https://tiger.test/activity/events/api/${apiPath}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: `https://${BOT_ID}.discordsays.com`,
        "X-CSRF-Token": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }), fixture.env, withDiscordGlobalLimit(fixture.transport, createDiscordGlobalLimit()), () => new Date(at)));

    assert.ok(response !== null, "activity PATCH must be handled");

    return response;
  };
}

test("website and Activity PATCH routes preserve details, settings, followRaidChannel, timing, and access rules", async t => {
  const baseDetails = {
    title: "Updated Run",
    description: "Bring flasks",
    startsAt: "2026-12-21T01:00:00+00:00",
    endsAt: "2026-12-21T03:00:00+00:00",
    timeZone: "America/Chicago",
    reminder: false,
  };

  for (const surface of ["website", "activity"] as const) {
    const dungeon = createFixture({ kind: "dungeon", cardPosted: true });

    t.after(() => dungeon.close());
    const organizerPatch = await makeSurfacePatch(dungeon, surface, ORGANIZER_ID);
    const dungeonOk = await organizerPatch(`dungeons/${EVENT_ID}`, { ...baseDetails, expectedVersion: 1 });

    assert.equal(dungeonOk.status, 200);
    assert.equal(dungeonOk.headers.get("Cache-Control"), "private, no-store");
    assert.equal(dungeonOk.headers.get("Vary"), surface === "website" ? "Cookie" : "Authorization, Origin");
    assert.equal(dungeonOk.headers.has("Set-Cookie"), false);
    const dungeonSaved = Schema.decodeUnknownSync(patchEventSchema)(await dungeonOk.json());

    assert.equal(dungeonSaved.title, "Updated Run");
    assert.equal(dungeonSaved.startsAt, "2026-12-21T01:00:00.000Z");
    assert.deepEqual(dungeonSaved.reminderMinutes, []);
    assert.equal(dungeon.counts().readCount, 1);
    assert.equal(dungeon.counts().editCount, 1);

    const wrongKind = await organizerPatch(`battlegrounds/${EVENT_ID}`, { ...baseDetails, capacity: 5, expectedVersion: 2 });

    assert.equal(wrongKind.status, 404);
    const forbiddenSettings = await organizerPatch(`events/${EVENT_ID}`, { expectedVersion: 2 });

    assert.equal(forbiddenSettings.status, 403);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await forbiddenSettings.json()), { error: "Only a current officer can manage event settings." });
    assert.equal(dungeon.counts().editCount, 1);

    const otherPatch = await makeSurfacePatch(dungeon, surface, OTHER_ID);
    const otherDenied = await otherPatch(`dungeons/${EVENT_ID}`, { ...baseDetails, title: "Steal", expectedVersion: 2 });

    assert.equal(otherDenied.status, 403);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await otherDenied.json()), { error: "Only the run organizer or a current officer can change this run." });
    assert.equal(dungeon.counts().editCount, 1);

    const general = createFixture({ kind: "general", includeRequiredRole: true });

    t.after(() => general.close());
    const officerGeneralPatch = await makeSurfacePatch(general, surface, OFFICER_ID);

    const fullSettings = {
      kind: "general",
      title: "Guild Summit",
      description: "Agenda inside",
      startsAt: "2026-12-22T02:00:00Z",
      endsAt: "2026-12-22T04:30:00Z",
      timeZone: "America/Chicago",
      channelId: LFG_CHANNEL_ID,
      status: "published",
      capacity: 40,
      options: [{ id: "main", label: "Attending", capacity: 35, emoji: "🔥", requiredRoleIds: [REQUIRED_ROLE_ID], reminders: false }],
      reminderMinutes: [60, 15],
      publishAt: "2026-12-21T02:00:00Z",
      signupClosesAt: "2026-12-22T01:00:00Z",
      requiredRoleIds: [REQUIRED_ROLE_ID],
      attendeeRole: { mode: "none" },
      createThread: false,
      autoDelete: true,
      reminderMessage: "Check the pins.",
      repeat: { frequency: "weekly", interval: 2, count: 4 },
      unofficial: false,
      expectedVersion: 1,
    };

    const settingsRes = await officerGeneralPatch(`events/${EVENT_ID}`, fullSettings);

    assert.equal(settingsRes.status, 200);
    const settingsSaved = Schema.decodeUnknownSync(patchEventSchema)(await settingsRes.json());

    assert.equal(settingsSaved.title, "Guild Summit");
    assert.equal(settingsSaved.publishAt, "2026-12-21T02:00:00.000Z");
    assert.equal(settingsSaved.signupClosesAt, "2026-12-22T01:00:00.000Z");
    assert.equal(settingsSaved.autoDelete, true);
    assert.equal(settingsSaved.createThread, false);
    assert.equal(settingsSaved.reminderMessage, "Check the pins.");
    assert.deepEqual(settingsSaved.reminderMinutes, [60, 15]);
    assert.deepEqual(settingsSaved.repeat, { frequency: "weekly", interval: 2, count: 4 });
    assert.deepEqual(settingsSaved.options, [{ id: "main", label: "Attending", capacity: 35, emoji: "🔥", requiredRoleIds: [REQUIRED_ROLE_ID], reminders: false }]);

    const driftChannel = await officerGeneralPatch(`events/${EVENT_ID}`, { ...fullSettings, channelId: OPTIONAL_CHANNEL_ID, expectedVersion: 2 });

    assert.equal(driftChannel.status, 400);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await driftChannel.json()), { error: "The event kind and channel cannot change." });
    const badSettings = await officerGeneralPatch(`events/${EVENT_ID}`, { expectedVersion: 2 });

    assert.equal(badSettings.status, 400);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await badSettings.json()), { error: "Check the event settings." });
    const statusChange = await officerGeneralPatch(`events/${EVENT_ID}`, { ...fullSettings, status: "draft", expectedVersion: 2 });

    assert.equal(statusChange.status, 400);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await statusChange.json()), { error: "Use the publish or cancel action. The event channel cannot change." });

    general.store.applyCard(EVENT_ID, { type: "answered" });
    const signupRes = general.store.signup(ORGANIZER_ID, "Organizer", "main", T1, [REQUIRED_ROLE_ID]);

    assert.ok("event" in signupRes);

    const removeOpt = await officerGeneralPatch(`events/${EVENT_ID}`, {
      ...fullSettings,
      options: [{ id: "other", label: "Other", capacity: null }],
      expectedVersion: signupRes.event.version,
    });

    assert.equal(removeOpt.status, 409);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await removeOpt.json()), { error: "An option with signups cannot be removed." });

    const legacyGeneral = await officerGeneralPatch(`dungeons/${EVENT_ID}`, {
      ...baseDetails,
      startsAt: fullSettings.startsAt,
      endsAt: fullSettings.endsAt,
      title: "Legacy Title",
      expectedVersion: signupRes.event.version,
    });

    assert.equal(legacyGeneral.status, 200);
    const legacySaved = Schema.decodeUnknownSync(patchEventSchema)(await legacyGeneral.json());

    assert.equal(legacySaved.kind, "general");
    assert.deepEqual(legacySaved.reminderMinutes, [60, 15]);
    assert.equal(legacySaved.reminderMessage, "Check the pins.");
    assert.deepEqual(legacySaved.repeat, { frequency: "weekly", interval: 2, count: 4 });

    const unofficialRaid = createFixture({ kind: "unofficial_raid", channelId: OPTIONAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: true });

    t.after(() => unofficialRaid.close());
    const memberRaidPatch = await makeSurfacePatch(unofficialRaid, surface, ORGANIZER_ID);
    const memberRaidOk = await memberRaidPatch(`raids/${EVENT_ID}`, { ...baseDetails, title: "Member Raid 12", size: 12, expectedVersion: 1 });

    assert.equal(memberRaidOk.status, 200);
    assert.equal(Schema.decodeUnknownSync(patchEventSchema)(await memberRaidOk.json()).capacity, 12);
    const memberRaidOpt = await memberRaidPatch(`raids/${EVENT_ID}`, { ...baseDetails, size: 12, optional: true, expectedVersion: 2 });

    assert.equal(memberRaidOpt.status, 400);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await memberRaidOpt.json()), { error: "Check the raid dates and role places. The places must add up to the raid size." });

    const raidDetails = createFixture({ kind: "raid", channelId: OFFICIAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: false, publishAt: "2026-12-18T01:00:00.000Z" });

    t.after(() => raidDetails.close());
    const officerRaidDetailsPatch = await makeSurfacePatch(raidDetails, surface, OFFICER_ID);
    const raidMoved = await officerRaidDetailsPatch(`raids/${EVENT_ID}`, { ...baseDetails, size: 10, optional: true, expectedVersion: 1 });

    assert.equal(raidMoved.status, 200);
    const raidMovedBody = Schema.decodeUnknownSync(patchEventSchema)(await raidMoved.json());

    assert.equal(raidMovedBody.optional, true);
    assert.equal(raidMovedBody.publishAt, null);
    assert.equal(raidMovedBody.channelId, OPTIONAL_CHANNEL_ID);
    assert.deepEqual(raidDetails.moveTargets, [OPTIONAL_CHANNEL_ID]);

    const raidMoveFail = createFixture({
      kind: "raid",
      channelId: OPTIONAL_CHANNEL_ID,
      optional: true,
      optionalRaidsChannelId: OPTIONAL_CHANNEL_ID,
      cardPosted: false,
      failMoveCard: () => new Error("move failed"),
    });

    t.after(() => raidMoveFail.close());
    const officerRaidFailPatch = await makeSurfacePatch(raidMoveFail, surface, OFFICER_ID);
    const raidBack = await officerRaidFailPatch(`raids/${EVENT_ID}`, { ...baseDetails, size: 10, optional: false, expectedVersion: 1 });

    assert.equal(raidBack.status, 200);
    const raidBackBody = Schema.decodeUnknownSync(patchEventSchema)(await raidBack.json());

    assert.equal(raidBackBody.optional, false);
    assert.equal(raidBackBody.publishAt, "2026-12-19T01:00:00.000Z");
    assert.equal(raidBackBody.channelId, OPTIONAL_CHANNEL_ID);
    assert.deepEqual(raidMoveFail.moveTargets, [OFFICIAL_CHANNEL_ID]);

    const raidSettings = createFixture({ kind: "raid", channelId: OFFICIAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: true, publishAt: "2026-12-18T01:00:00.000Z" });

    t.after(() => raidSettings.close());
    const officerRaidSettingsPatch = await makeSurfacePatch(raidSettings, surface, OFFICER_ID);

    const raidSettingsRes = await officerRaidSettingsPatch(`events/${EVENT_ID}`, {
      kind: "raid",
      title: "Settings Raid",
      description: "",
      startsAt: "2026-12-21T01:00:00.000Z",
      endsAt: "2026-12-21T03:00:00.000Z",
      timeZone: "UTC",
      channelId: OFFICIAL_CHANNEL_ID,
      status: "published",
      capacity: 10,
      options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
      reminderMinutes: [],
      publishAt: "2026-12-18T01:00:00.000Z",
      createThread: true,
      unofficial: false,
      optional: true,
      expectedVersion: 1,
    });

    assert.equal(raidSettingsRes.status, 200);
    const raidSettingsBody = Schema.decodeUnknownSync(patchEventSchema)(await raidSettingsRes.json());

    assert.equal(raidSettingsBody.optional, true);
    assert.equal(raidSettingsBody.publishAt, "2026-12-18T01:00:00.000Z");
    assert.equal(raidSettingsBody.channelId, OFFICIAL_CHANNEL_ID);
    assert.equal(raidSettings.counts().moveCount, 0);

    const startedFixture = createFixture({ kind: "dungeon" });

    t.after(() => startedFixture.close());
    const startedPatch = await makeSurfacePatch(startedFixture, surface, ORGANIZER_ID, STARTS_AT);
    const startedRes = await startedPatch(`dungeons/${EVENT_ID}`, { ...baseDetails, expectedVersion: 1 });

    assert.equal(startedRes.status, 409);
    assert.equal(startedFixture.counts().editCount, 0);

    const cancelledFixture = createFixture({ kind: "general" });

    t.after(() => cancelledFixture.close());
    assert.ok("event" in cancelledFixture.store.transition("cancelled", T1));
    const cancelledPatch = await makeSurfacePatch(cancelledFixture, surface, OFFICER_ID);
    const cancelledRes = await cancelledPatch(`events/${EVENT_ID}`, { ...fullSettings, expectedVersion: 2 });

    assert.equal(cancelledRes.status, 409);
    assert.equal(cancelledFixture.counts().editCount, 0);
  }
});

test("website and Activity PATCH separate faults, recover lost replies without duplicate writes, and match chat and installer", async t => {
  const detailsBody = {
    title: "Updated",
    description: "Note",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    reminder: false,
  };

  for (const surface of ["website", "activity"] as const) {
    let editFault: "throw" | "forbid" | "none" = "throw";

    const lost = createFixture({
      kind: "dungeon",
      cardPosted: true,
      commitBeforeEditThrow: true,
      failEdit: () => {
        if (editFault === "throw") return new Error("dropped patch reply");

        if (editFault === "forbid") assert.fail("retry must not call stub.edit");

        return undefined;
      },
    });

    t.after(() => lost.close());
    const patch = await makeSurfacePatch(lost, surface, ORGANIZER_ID);
    const first = await patch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 });

    assert.equal(first.status, 503);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await first.json()), { error: "The edit could not be confirmed." });
    assert.equal(lost.current().version, 2);
    assert.equal(lost.counts().editCount, 1);

    editFault = "forbid";
    const retry = await patch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 });

    assert.equal(retry.status, 200);
    assert.equal(Schema.decodeUnknownSync(patchEventSchema)(await retry.json()).version, 2);
    assert.equal(lost.counts().editCount, 1);

    editFault = "none";
    const stale = await patch(`dungeons/${EVENT_ID}`, { ...detailsBody, title: "Conflicting", expectedVersion: 1 });

    assert.equal(stale.status, 409);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await stale.json()), { error: "This event changed. Reload it before saving." });
    assert.equal(lost.current().title, "Updated");

    const settingsOutage = createFixture({
      kind: "general",
      requiredRoleIds: [REQUIRED_ROLE_ID],
      failRoles: call => (call >= 3 ? new Error("roles outage") : undefined),
    });

    t.after(() => settingsOutage.close());
    const outagePatch = await makeSurfacePatch(settingsOutage, surface, OFFICER_ID);

    const outageRes = await outagePatch(`events/${EVENT_ID}`, {
      kind: "general",
      title: "Changed",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      timeZone: "UTC",
      channelId: LFG_CHANNEL_ID,
      status: "published",
      options: [{ id: "attend", label: "Attend", capacity: 10 }],
      requiredRoleIds: [REQUIRED_ROLE_ID],
      expectedVersion: 1,
    });

    assert.equal(outageRes.status, 503);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await outageRes.json()), { error: "Event settings could not be checked. Try again." });
    assert.equal(settingsOutage.counts().editCount, 0);

    const lockedPost = createFixture({
      kind: "general",
      cardPosted: true,
      editResult: () => ({ error: "The post time cannot change after the event card was sent.", status: 409 }),
    });

    t.after(() => lockedPost.close());
    const lockedPatch = await makeSurfacePatch(lockedPost, surface, OFFICER_ID);

    const lockedRes = await lockedPatch(`events/${EVENT_ID}`, {
      kind: "general",
      title: "Changed",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      timeZone: "UTC",
      channelId: LFG_CHANNEL_ID,
      status: "published",
      options: [{ id: "attend", label: "Attend", capacity: 10 }],
      publishAt: "2026-12-19T00:00:00.000Z",
      expectedVersion: 1,
    });

    assert.equal(lockedRes.status, 409);
    assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await lockedRes.json()), { error: "The post time cannot change after the event card was sent." });
  }

  const direct = createFixture({ kind: "dungeon" });

  t.after(() => direct.close());

  const noSecretRes = await runEffect(direct.env, handleEventApi(new Request(`https://tiger.test/events/api/dungeons/${EVENT_ID}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...detailsBody, expectedVersion: 1 }),
  }), { ...direct.env, FORM_SECRET: "" }, withDiscordGlobalLimit(direct.transport, createDiscordGlobalLimit()), T1, { actor: actorOf(ORGANIZER_ID), csrfToken: "csrf", surface: "website" }));

  assert.equal(noSecretRes.status, 503);
  assert.deepEqual(Schema.decodeUnknownSync(patchErrorSchema)(await noSecretRes.json()), { error: "Events are not available here." });
  assert.equal(direct.counts().editCount, 0);

  const settingsInput = decodeEventInputStripped(direct.current());

  const unverifiedOrganizerSettings = await runEffect(direct.env, runEventEdit(direct.env, withDiscordGlobalLimit(direct.transport, createDiscordGlobalLimit()), {
    memberId: ORGANIZER_ID,
    verifiedMember: actorOf(ORGANIZER_ID),
    eventId: EVENT_ID,
    version: 1,
    source: "website",
    mode: "settings",
    input: { ...settingsInput, title: "Bypass" },
    now: T1,
  }));

  assert.equal(unverifiedOrganizerSettings.kind, "refused");
  assert.equal(unverifiedOrganizerSettings.decision.status, 403);
  assert.equal(unverifiedOrganizerSettings.decision.message, "Only a current officer can manage event settings.");

  const wrongDetailsKind = await runEffect(direct.env, runEventEdit(direct.env, withDiscordGlobalLimit(direct.transport, createDiscordGlobalLimit()), {
    memberId: ORGANIZER_ID,
    verifiedMember: actorOf(ORGANIZER_ID),
    eventId: EVENT_ID,
    version: 1,
    source: "activity",
    mode: "details",
    detailsKind: "battleground",
    details: { ...detailsBody, capacity: 10 },
    now: T1,
  }));

  assert.equal(wrongDetailsKind.kind, "refused");
  assert.equal(wrongDetailsKind.decision.status, 404);

  const leaseErr = new LeaseLost("lease lost");
  const leaseFixture = createFixture({ kind: "general", failEdit: () => leaseErr });

  t.after(() => leaseFixture.close());
  const generalInput = decodeEventInputStripped(leaseFixture.current());

  await assert.rejects(runEffect(leaseFixture.env, runEventEdit(leaseFixture.env, withDiscordGlobalLimit(leaseFixture.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER_ID,
    verifiedMember: actorOf(OFFICER_ID, true),
    eventId: EVENT_ID,
    version: 1,
    source: "website",
    mode: "settings",
    input: { ...generalInput, title: "New" },
    now: T1,
  })), err => err === leaseErr);

  let dropSettings = true;

  const lostSettings = createFixture({
    kind: "general",
    commitBeforeEditThrow: true,
    failEdit: () => (dropSettings ? new Error("dropped settings reply") : assert.fail("settings retry must not call stub.edit")),
  });

  t.after(() => lostSettings.close());
  const lostSettingsPatch = await makeSurfacePatch(lostSettings, "activity", OFFICER_ID);
  const lostSettingsPayload = { ...decodeEventInputStripped(lostSettings.current()), title: "Saved Settings", expectedVersion: 1 };

  assert.equal((await lostSettingsPatch(`events/${EVENT_ID}`, lostSettingsPayload)).status, 503);
  dropSettings = false;
  assert.equal((await lostSettingsPatch(`events/${EVENT_ID}`, lostSettingsPayload)).status, 200);
  assert.equal(lostSettings.counts().editCount, 1);

  const noThreadSettings = createFixture({ kind: "general", botCanManageThreads: false });

  t.after(() => noThreadSettings.close());
  const noThreadPatch = await makeSurfacePatch(noThreadSettings, "website", OFFICER_ID);
  const noThreadRes = await noThreadPatch(`events/${EVENT_ID}`, { ...decodeEventInputStripped(noThreadSettings.current()), title: "Blocked", expectedVersion: 1 });

  assert.equal(noThreadRes.status, 403);
  assert.equal(noThreadSettings.counts().editCount, 0);

  const missingRoleSettings = createFixture({ kind: "general", requiredRoleIds: [REQUIRED_ROLE_ID], includeRequiredRole: false });

  t.after(() => missingRoleSettings.close());
  const missingRolePatch = await makeSurfacePatch(missingRoleSettings, "activity", OFFICER_ID);
  const missingRoleRes = await missingRolePatch(`events/${EVENT_ID}`, { ...decodeEventInputStripped(missingRoleSettings.current()), title: "Missing Role", expectedVersion: 1 });

  assert.equal(missingRoleRes.status, 400);
  assert.equal(missingRoleSettings.counts().editCount, 0);

  const postedNoBot = createFixture({ kind: "dungeon", cardPosted: true, botCanPost: false });

  t.after(() => postedNoBot.close());
  assert.equal((await (await makeSurfacePatch(postedNoBot, "website", ORGANIZER_ID))(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 403);
  assert.equal(postedNoBot.counts().editCount, 0);

  const unpostedNoBot = createFixture({ kind: "dungeon", cardPosted: false, botCanPost: false });

  t.after(() => unpostedNoBot.close());
  assert.equal((await (await makeSurfacePatch(unpostedNoBot, "activity", ORGANIZER_ID))(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 200);

  const patchRace = createFixture({
    kind: "dungeon",
    beforeEdit: store => {
      store.moveChannel(OPTIONAL_CHANNEL_ID, T1);
    },
  });

  t.after(() => patchRace.close());
  const racePatch = await makeSurfacePatch(patchRace, "website", ORGANIZER_ID);
  const raceRes = await racePatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 });

  assert.equal(raceRes.status, 409);
  assert.equal(patchRace.current().title, "Synthetic Dungeon");

  const addonEnv = await openFixture();

  t.after(() => addonEnv.database.close());
  addonEnv.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);
  const addonKey = (await addonEnv.memberInstall(ORGANIZER_ID)).update_key;
  const chatEq = createFixture({ kind: "dungeon" });
  const addonEq = createFixture({ kind: "dungeon" });
  const webEq = createFixture({ kind: "dungeon" });
  const actEq = createFixture({ kind: "dungeon" });

  t.after(() => {
    chatEq.close();
    addonEq.close();
    webEq.close();
    actEq.close();
  });

  const eqTool = (effectTools(chatEq.env, eventTools(chatEq.env, withDiscordGlobalLimit(chatEq.transport, createDiscordGlobalLimit()), { requester: ORGANIZER_ID, now: T1, requestId: "req-eq" }))).find(tool => tool.definition.function.name === "edit_run");

  assert.ok(eqTool !== undefined);
  const webEqPatch = await makeSurfacePatch(webEq, "website", ORGANIZER_ID);
  const actEqPatch = await makeSurfacePatch(actEq, "activity", ORGANIZER_ID);
  const eqChatReply = Schema.Struct({ outcome: Schema.optional(Schema.String), error: Schema.optional(Schema.String), run: Schema.optional(Schema.Struct({ title: Schema.String, notes: Schema.String, version: Schema.Finite })) });
  const eqAddonReply = Schema.Struct({ outcome: Schema.String, reason: Schema.String, result: Schema.String, event_id: Schema.String });

  const eqAddon = async (commandId: string, version: number) => {
    const res = await runEffect(addonEnv.d1, handleCalendarRequest(new Request("https://example.test/api/addon/calendar/action", {
      method: "POST",
      headers: { Authorization: `Bearer ${addonKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command_id: commandId, op: "edit", event_id: EVENT_ID, version, title: "Updated", notes: "Note" }),
    }), addonEq.env, T1, withDiscordGlobalLimit(addonEq.transport, createDiscordGlobalLimit())));

    const { outcome, reason, result } = Schema.decodeUnknownSync(eqAddonReply)(await res.json());

    return { outcome, reason, result };
  };

  assert.match(Schema.decodeUnknownSync(eqChatReply)(JSON.parse(await runPure(eqTool.run(JSON.stringify({ eventId: EVENT_ID, version: 2, title: "Updated", notes: "Note" }))))).error ?? "", /changed after your read/u);
  assert.deepEqual(await eqAddon("cmd-eq-stale-1", 2), { outcome: "refused", reason: "stale", result: "" });
  assert.equal((await webEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 2 })).status, 409);
  assert.equal((await actEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 2 })).status, 409);

  assert.equal(Schema.decodeUnknownSync(eqChatReply)(JSON.parse(await runPure(eqTool.run(JSON.stringify({ eventId: EVENT_ID, version: 1, title: "Updated", notes: "Note" }))))).outcome, "edited");
  assert.deepEqual(await eqAddon("cmd-eq-ok-0001", 1), { outcome: "applied", reason: "", result: "edited" });
  assert.equal((await webEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 200);
  assert.equal((await actEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 200);

  assert.equal(chatEq.counts().editCount, 2);

  for (const fx of [addonEq, webEq, actEq]) {
    assert.deepEqual(
      [fx.current().title, fx.current().description, fx.current().version],
      [chatEq.current().title, chatEq.current().description, chatEq.current().version],
    );
    assert.equal(fx.counts().editCount, 2);
  }

  assert.equal(Schema.decodeUnknownSync(eqChatReply)(JSON.parse(await runPure(eqTool.run(JSON.stringify({ eventId: EVENT_ID, version: 1, title: "Updated", notes: "Note" }))))).outcome, "edited");
  assert.equal((await eqAddon("cmd-eq-ok-0002", 1)).outcome, "applied");
  assert.equal((await webEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 200);
  assert.equal((await actEqPatch(`dungeons/${EVENT_ID}`, { ...detailsBody, expectedVersion: 1 })).status, 200);

  for (const fx of [chatEq, addonEq, webEq, actEq]) {
    assert.equal(fx.counts().editCount, 2);
    assert.equal(fx.current().version, 2);
  }
});

async function openOwnerFixture(t: TestContext, options: {
  readonly beforeSql?: () => void;
  readonly beforeAlarm?: () => Promise<void>;
  readonly onChannels?: (call: number) => Promise<void> | undefined;
  readonly onDiscordFetch?: (url: string, method: string, call: number) => Promise<Response | undefined> | undefined;
} = {}) {
  const { d1, database } = openMigratedDatabase();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let nowMs = Date.parse(T1);

  Date.now = () => nowMs;
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Officer', 'officer', '[]', ?)").run(OFFICER_ID, T0);
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Organizer', 'raider', '[]', ?)").run(ORGANIZER_ID, T0);

  const EventObject = await loadEventObject(t);

  interface OwnerEntry {
    readonly db: DatabaseSync;
    writes: number;
    nonSelect: number;
    alarm: number | null;
    editCalls: number;
    moveCalls: number;
    peekCalls: number;
    peekEditCalls: number;
    dropNextEdit: boolean;
    failNextPeek: Error | null;
    forwardPeek: boolean;
    object: InstanceType<typeof EventObject> | null;
  }

  const databases = new Map<string, OwnerEntry>();
  const discordPosts: Array<{ readonly channelId: string; readonly method: string; readonly path: string }> = [];
  let discordFetchCalls = 0;
  let channelCalls = 0;
  let messageSeq = 0;

  const discordFetch: typeof fetch = async (target, init) => {
    const url = target instanceof Request ? target.url : target.toString();
    const method = init?.method ?? (target instanceof Request ? target.method : "GET");
    const path = new URL(url).pathname.replace(/^\/api\/v10/u, "");

    discordFetchCalls++;

    if (options.onDiscordFetch !== undefined) {
      const override = await options.onDiscordFetch(path, method, discordFetchCalls);

      if (override !== undefined) return override;
    }

    if (path === `/guilds/${GUILD_ID}`) return Response.json({ id: GUILD_ID, owner_id: "900000000000000001" });

    if (path === "/users/@me") return Response.json({ id: BOT_ID });

    if (path === `/guilds/${GUILD_ID}/emojis`) return Response.json([]);

    if (path === `/guilds/${GUILD_ID}/members/${BOT_ID}`) return Response.json({ user: { id: BOT_ID }, roles: [] });

    if (path.startsWith(`/guilds/${GUILD_ID}/members/`)) {
      const memberId = path.split("/").at(-1) ?? "";

      return Response.json({
        user: { id: memberId, username: `user_${memberId.slice(-1)}` },
        roles: memberId === OFFICER_ID ? [OFFICER_ROLE_ID] : [],
      });
    }

    if (path === `/guilds/${GUILD_ID}/roles`) {
      return Response.json([
        { id: GUILD_ID, name: "@everyone", permissions: (VIEW_PERMS | POST_PERMS | THREAD_PERMS).toString(), position: 0, managed: false },
        { id: OFFICER_ROLE_ID, name: "Officer", permissions: POST_PERMS.toString(), position: 2, managed: false },
      ]);
    }

    if (path === `/guilds/${GUILD_ID}/channels`) {
      channelCalls++;

      if (options.onChannels !== undefined) await options.onChannels(channelCalls);

      const makeChannel = (id: string, name: string) => ({
        id,
        guild_id: GUILD_ID,
        name,
        type: 0,
        permission_overwrites: [{ id: BOT_ID, type: 1, allow: (POST_PERMS | THREAD_PERMS).toString(), deny: "0" }],
      });

      return Response.json([
        makeChannel(LFG_CHANNEL_ID, "lfg"),
        makeChannel(OFFICIAL_CHANNEL_ID, "official-raids"),
        makeChannel(OPTIONAL_CHANNEL_ID, "optional-raids"),
      ]);
    }

    const postMessage = /^\/channels\/(\d+)\/messages$/u.exec(path);

    if (postMessage?.[1] !== undefined && method === "GET") return Response.json([]);

    if (postMessage?.[1] !== undefined && method === "POST") {
      messageSeq++;
      const id = `6000000000000000${String(messageSeq).padStart(2, "0")}`;

      discordPosts.push({ channelId: postMessage[1], method, path });

      return Response.json({ id, channel_id: postMessage[1] });
    }

    const patchMessage = /^\/channels\/(\d+)\/messages\/(\d+)$/u.exec(path);

    if (patchMessage?.[1] !== undefined && patchMessage[2] !== undefined && method === "GET") {
      return Response.json({ id: patchMessage[2], channel_id: patchMessage[1] });
    }

    if (patchMessage?.[1] !== undefined && patchMessage[2] !== undefined && method === "PATCH") {
      discordPosts.push({ channelId: patchMessage[1], method, path });

      return Response.json({ id: patchMessage[2], channel_id: patchMessage[1] });
    }

    if (patchMessage?.[1] !== undefined && method === "DELETE") return new Response(null, { status: 204 });

    const startThread = /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/u.exec(path);

    if (startThread?.[2] !== undefined && method === "POST") return Response.json({ id: startThread[2] });

    if (/^\/channels\/\d+$/u.test(path) && (method === "PATCH" || method === "DELETE")) return new Response(null, { status: 204 });

    if (/^\/channels\/\d+\/thread-members\/\d+$/u.test(path)) return new Response(null, { status: 204 });

    return Response.json({ message: `unexpected ${method} ${path}` }, { status: 404 });
  };

  globalThis.fetch = discordFetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;

    for (const entry of databases.values()) entry.db.close();
    database.close();
  });

  const entryOf = (id: string) => {
    const existing = databases.get(id);

    if (existing !== undefined) return existing;

    const created: OwnerEntry = {
      db: new DatabaseSync(":memory:"),
      writes: 0,
      nonSelect: 0,
      alarm: null,
      editCalls: 0,
      moveCalls: 0,
      peekCalls: 0,
      peekEditCalls: 0,
      dropNextEdit: false,
      failNextPeek: null,
      forwardPeek: true,
      object: null,
    };

    databases.set(id, created);

    return created;
  };

  const openObject = (id: string) => {
    const entry = entryOf(id);

    if (entry.object !== null) return entry.object;
    const rawSql = sqliteEventSql(entry.db);

    const ctx: ConstructorParameters<typeof EventObject>[0] = {
      waitUntil: () => undefined,
      storage: {
        get: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
        getAlarm: async () => entry.alarm,
        setAlarm: async value => {
          await options.beforeAlarm?.();
          entry.alarm = value instanceof Date ? value.getTime() : value;
        },
        deleteAlarm: async () => { entry.alarm = null; },
        transactionSync: closure => rawSql.transactionSync === undefined ? closure() : rawSql.transactionSync(closure),
        sql: {
          exec: (query, ...bindings) => {
            options.beforeSql?.();

            if (!query.startsWith("SELECT")) {
              entry.nonSelect++;

              if (/^(?:INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP)\b/u.test(query)) entry.writes++;
            }

            return rawSql.exec(query, ...bindings);
          },
        },
      },
    };

    entry.object = new EventObject(ctx, {
      DB: d1,
      FORM_SECRET: SECRET,
      DISCORD_BOT_TOKEN: "synthetic-token",
      DISCORD_GUILD_ID: GUILD_ID,
      DISCORD_APPLICATION_ID: BOT_ID,
      DISCORD_CLIENT_SECRET: "synthetic-client-secret",
      PUBLIC_SITE_ORIGIN: "https://tiger.test",
    });

    return entry.object;
  };

  const objects: EventNamespace = {
    getByName: id => {
      const entry = entryOf(id);

      const base: EventObjectStub = {
        create: (...args) => openObject(id).create(...args),
        read: (...args) => openObject(id).read(...args),
        signup: (...args) => openObject(id).signup(...args),
        edit: async (...args) => {
          entry.editCalls++;
          const result = await openObject(id).edit(...args);

          if (entry.dropNextEdit) {
            entry.dropNextEdit = false;
            throw new Error("dropped edit reply after commit");
          }

          return result;
        },
        transition: (...args) => openObject(id).transition(...args),
        moveCard: async (...args) => {
          entry.moveCalls++;

          return openObject(id).moveCard(...args);
        },
        wake: () => openObject(id).wake(),
      };

      if (entry.forwardPeek) {
        base.peekClearedPublishEdit = async (...args) => {
          entry.peekCalls++;

          if (entry.failNextPeek !== null) {
            const err = entry.failNextPeek;

            entry.failNextPeek = null;
            throw err;
          }

          return openObject(id).peekClearedPublishEdit(...args);
        };

        base.peekEditOperation = async (...args) => {
          entry.peekEditCalls++;

          return openObject(id).peekEditOperation(...args);
        };
      }

      return base;
    },
  };

  const env: WithDb<EventAppEnv> = {
    DB: d1,
    FORM_SECRET: SECRET,
    PUBLIC_SITE_ORIGIN: "https://tiger.test",
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_CLIENT_SECRET: "synthetic-client-secret",
    DISCORD_ACTIVITY_MODE: "configured",
    DISCORD_BOT_TOKEN: "synthetic-token",
    DISCORD_GUILD_ID: GUILD_ID,
    DISCORD_RANK_ROLE_IDS: JSON.stringify({ officer: OFFICER_ROLE_ID }),
    DISCORD_RAID_SIGNUPS_CHANNEL_ID: OFFICIAL_CHANNEL_ID,
    DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: OPTIONAL_CHANNEL_ID,
    EVENT_OBJECT: objects,
    ASSETS: { fetch: async () => new Response("unused") },
  };

  return {
    env,
    database,
    transport: discordFetch,
    discordPosts,
    setNow: (iso: string) => { nowMs = Date.parse(iso); },
    entry: entryOf,
    object: openObject,
    restart: (id: string) => { entryOf(id).object = null; },
  };
}

test("clearing scheduled publishAt retries safely against EventObject without duplicate writes or bypassing guards", async t => {
  const scheduledInput = (title = "Scheduled Gathering") => decodeEventInput({
    kind: "general",
    title,
    description: "Meet at entrance",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    channelId: LFG_CHANNEL_ID,
    status: "published",
    publishAt: SCHEDULED_AT,
    createThread: true,
    options: [{ id: "attend", label: "Attend", capacity: 10 }],
  });

  for (const surface of ["website", "activity"] as const) {
    const fx = await openOwnerFixture(t);
    const created = await fx.object(EVENT_ID).create(EVENT_ID, scheduledInput(), OFFICER_ID, T0);

    assert.ok("event" in created, `${surface}: event must be created`);
    const patch = await makeSurfacePatch(fx, surface, OFFICER_ID, T1);
    const clearBody = { ...scheduledInput("Release Now"), publishAt: null, expectedVersion: 1 };

    fx.entry(EVENT_ID).dropNextEdit = true;
    const lost = await patch(`events/${EVENT_ID}`, clearBody, T1);

    assert.equal(lost.status, 503, `${surface}: dropped edit reply returns 503`);
    const saved = await fx.object(EVENT_ID).read();

    assert.equal(saved?.version, 2);
    assert.equal(saved?.publishAt, T1);
    assert.equal(saved?.updatedAt, T1);

    fx.restart(EVENT_ID);
    fx.setNow(T2);
    const writesBefore = fx.entry(EVENT_ID).writes;
    const editsBefore = fx.entry(EVENT_ID).editCalls;
    const retry = await patch(`events/${EVENT_ID}`, clearBody, T2);

    assert.equal(retry.status, 200, `${surface}: retrying cleared publishAt with old version must succeed`);
    const retryBody = Schema.decodeUnknownSync(patchEventSchema)(await retry.json());

    assert.equal(retryBody.version, 2);
    assert.equal(retryBody.publishAt, T1);
    assert.equal(fx.entry(EVENT_ID).writes, writesBefore, `${surface}: retry must perform no SQLite write`);
    assert.equal(fx.entry(EVENT_ID).editCalls, editsBefore, `${surface}: retry must not call stub.edit again`);

    const directRetry = await fx.object(EVENT_ID).edit({ ...scheduledInput("Release Now"), publishAt: null }, 1, T2);

    assert.ok("event" in directRetry && directRetry.event.version === 2 && directRetry.event.publishAt === T1);
    assert.equal(fx.entry(EVENT_ID).writes, writesBefore);

    const changed = await patch(`events/${EVENT_ID}`, { ...clearBody, title: "Different" }, T2);

    assert.equal(changed.status, 409, `${surface}: changed title must not match replay`);
    const stillValid = await patch(`events/${EVENT_ID}`, clearBody, T2);

    assert.equal(stillValid.status, 200, `${surface}: failed changed retry must not erase the receipt`);

    const nonNull = await patch(`events/${EVENT_ID}`, { ...clearBody, publishAt: "2026-12-19T01:00:00.000Z" }, T2);

    assert.equal(nonNull.status, 409);

    fx.entry(EVENT_ID).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, ?)").run(`event:${EVENT_ID}:card-attempt`, String(Date.parse(T2)));
    const retryDuringAttempt = await patch(`events/${EVENT_ID}`, clearBody, T2);

    assert.equal(retryDuringAttempt.status, 200, `${surface}: exact retry succeeds during in-flight card post`);
    const freshDuringAttempt = await patch(`events/${EVENT_ID}`, { ...clearBody, expectedVersion: 2 }, T2);

    assert.equal(freshDuringAttempt.status, 409, `${surface}: fresh v2 clear is blocked during card post`);
    assert.equal(Schema.decodeUnknownSync(patchErrorSchema)(await freshDuringAttempt.json()).error, "The event card is being posted. Try again in a moment.");

    fx.entry(EVENT_ID).db.prepare("DELETE FROM event_posts WHERE job_key = ?").run(`event:${EVENT_ID}:card-attempt`);
    fx.entry(EVENT_ID).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${EVENT_ID}:card-posted`);
    const retryAfterPost = await patch(`events/${EVENT_ID}`, clearBody, T2);

    assert.equal(retryAfterPost.status, 200, `${surface}: exact retry succeeds after card post`);
    const freshAfterPost = await patch(`events/${EVENT_ID}`, { ...clearBody, expectedVersion: 2 }, T2);

    assert.equal(freshAfterPost.status, 409, `${surface}: fresh v2 clear hits post-time lock after card post`);
    assert.equal(Schema.decodeUnknownSync(patchErrorSchema)(await freshAfterPost.json()).error, "The post time cannot change after the event card was sent.");

    const changedAfterPost = await patch(`events/${EVENT_ID}`, { ...clearBody, title: "Changed After Post" }, T2);

    assert.equal(changedAfterPost.status, 409, `${surface}: changed v1 clear hits post-time lock after card post`);
    assert.equal(Schema.decodeUnknownSync(patchErrorSchema)(await changedAfterPost.json()).error, "The post time cannot change after the event card was sent.");
  }

  const fx = await openOwnerFixture(t);
  const patch = await makeSurfacePatch(fx, "website", OFFICER_ID, T1);
  const clearBody = { ...scheduledInput("Release Now"), publishAt: null, expectedVersion: 1 };

  const rollbackId = "0123456789abcdef";
  const owner = fx.object(rollbackId);
  const original = await owner.create(rollbackId, scheduledInput(), OFFICER_ID, T0);

  assert.ok("event" in original);
  fx.entry(rollbackId).db.exec(`
    CREATE TRIGGER reject_receipt BEFORE INSERT ON event_posts
    WHEN NEW.job_key = 'cleared-publish-edit'
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;
  `);

  const clear = { ...scheduledInput("Release Now"), publishAt: null };

  await assert.rejects(owner.edit(clear, 1, T1), /receipt unavailable/u);
  fx.restart(rollbackId);

  const restored = await fx.object(rollbackId).read();

  assert.equal(restored?.version, 1);
  assert.equal(restored?.publishAt, SCHEDULED_AT);
  assert.equal(await fx.object(rollbackId).peekClearedPublishEdit(rollbackId, clear, 1), false);
  fx.entry(rollbackId).db.exec("DROP TRIGGER reject_receipt");
  assert.ok("event" in await fx.object(rollbackId).edit(clear, 1, T2));

  fx.entry(rollbackId).db.exec(`
    CREATE TRIGGER reject_deletion BEFORE DELETE ON event_posts
    WHEN OLD.job_key = 'cleared-publish-edit'
    BEGIN SELECT RAISE(ABORT, 'receipt deletion failed'); END;
  `);
  await assert.rejects(fx.object(rollbackId).edit({ ...scheduledInput("New title"), publishAt: T2 }, 2, T2), /receipt deletion failed/u);
  fx.restart(rollbackId);
  assert.equal((await fx.object(rollbackId).read())?.version, 2);
  assert.equal(await fx.object(rollbackId).peekClearedPublishEdit(rollbackId, clear, 1), true);

  const otherChangeId = "0123456789abcde1";
  assert.ok("event" in await fx.object(otherChangeId).create(otherChangeId, scheduledInput(), OFFICER_ID, T0));
  assert.equal((await patch(`events/${otherChangeId}`, clearBody, T1)).status, 200);
  assert.equal((await patch(`events/${otherChangeId}`, { ...scheduledInput("Later Edit"), publishAt: T1, expectedVersion: 2 }, T2)).status, 200);
  assert.equal((await patch(`events/${otherChangeId}`, clearBody, T2)).status, 409, "later edit invalidates cleared-publish retry");

  const explicitId = "0123456789abcde2";
  assert.ok("event" in await fx.object(explicitId).create(explicitId, scheduledInput(), OFFICER_ID, T0));
  assert.equal((await patch(`events/${explicitId}`, { ...scheduledInput("Release Now"), publishAt: T1, expectedVersion: 1 }, T1)).status, 200);
  assert.equal((await patch(`events/${explicitId}`, clearBody, T2)).status, 409, "explicit publishAt equal to edit time does not match null retry");

  const lockedId = "0123456789abcde3";
  assert.ok("event" in await fx.object(lockedId).create(lockedId, scheduledInput(), OFFICER_ID, T0));
  fx.entry(lockedId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${lockedId}:card-posted`);
  const lockedClear = await patch(`events/${lockedId}`, clearBody, T1);

  assert.equal(lockedClear.status, 409, "never-cleared posted event refuses publishAt clear");
  assert.equal(Schema.decodeUnknownSync(patchErrorSchema)(await lockedClear.json()).error, "The post time cannot change after the event card was sent.");

  const receiptSource = fx.entry(otherChangeId);
  assert.equal((await patch(`events/${otherChangeId}`, { ...scheduledInput("Cleared Again"), publishAt: null, expectedVersion: 3 }, T2)).status, 200);
  const receiptRows = receiptSource.db.prepare("SELECT job_key, result_ref FROM event_posts WHERE job_key LIKE '%clear%'").all();
  const foreignId = "0123456789abcde4";

  assert.ok("event" in await fx.object(foreignId).create(foreignId, scheduledInput(), OFFICER_ID, T0));
  assert.equal((await patch(`events/${foreignId}`, { ...scheduledInput("Cleared Again"), publishAt: T2, expectedVersion: 1 }, T2)).status, 200);

  for (const row of receiptRows) {
    const parsed = Schema.decodeUnknownSync(Schema.Struct({ job_key: Schema.String, result_ref: Schema.String }))(row);

    fx.entry(foreignId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, ?)").run(parsed.job_key, parsed.result_ref);
  }

  assert.equal((await patch(`events/${foreignId}`, { ...scheduledInput("Cleared Again"), publishAt: null, expectedVersion: 3 }, T2)).status, 409, "foreign receipt cannot be reused");
  assert.equal((await patch(`events/${foreignId}`, { ...scheduledInput("Cleared Again"), publishAt: null, expectedVersion: 1 }, T2)).status, 409, "foreign receipt cannot match another event");

  const optionalOmittedId = "0123456789abcde5";

  const raidScheduled = decodeEventInput({
    kind: "raid",
    title: "Optional Raid",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    channelId: OPTIONAL_CHANNEL_ID,
    status: "published",
    capacity: 10,
    unofficial: false,
    optional: true,
    publishAt: SCHEDULED_AT,
    createThread: true,
    reminderMinutes: [],
    options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
  });

  assert.ok("event" in await fx.object(optionalOmittedId).create(optionalOmittedId, raidScheduled, OFFICER_ID, T0));
  const { optional: _ignored, ...raidWithoutOptional } = raidScheduled;

  fx.entry(optionalOmittedId).dropNextEdit = true;
  assert.equal((await patch(`events/${optionalOmittedId}`, { ...raidWithoutOptional, publishAt: null, expectedVersion: 1 }, T1)).status, 503);
  assert.equal((await patch(`events/${optionalOmittedId}`, { ...raidWithoutOptional, publishAt: null, expectedVersion: 1 }, T2)).status, 200, "raid edit omitting optional replays cleanly");

  const signupId = "0123456789abcde6";
  assert.ok("event" in await fx.object(signupId).create(signupId, scheduledInput(), OFFICER_ID, T0));
  assert.equal((await patch(`events/${signupId}`, clearBody, T1)).status, 200);
  fx.entry(signupId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${signupId}:card-posted`);
  assert.ok("event" in await fx.object(signupId).signup(ORGANIZER_ID, "Organizer", "attend", T2));
  assert.equal((await patch(`events/${signupId}`, clearBody, T2)).status, 409, "later signup invalidates cleared-publish retry");

  const runClearId = "0123456789abcde7";
  assert.ok("event" in await fx.object(runClearId).create(runClearId, scheduledInput(), OFFICER_ID, T0));
  fx.entry(runClearId).dropNextEdit = true;
  const runLost = await runEffect(fx.env, runEventEdit(fx.env, withDiscordGlobalLimit(fx.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: runClearId, version: 1, change: { postAt: null }, source: "guild_run", now: T1 }));

  assert.equal(runLost.kind, "unknown_commit");
  const runRetry = await runEffect(fx.env, runEventEdit(fx.env, withDiscordGlobalLimit(fx.transport, createDiscordGlobalLimit()), { memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true), eventId: runClearId, version: 1, change: { postAt: null }, source: "guild_run", now: T2 }));

  assert.equal(runRetry.kind, "applied");
  assert.equal(runRetry.decision.outcome, "unchanged");
  assert.equal(runRetry.event.publishAt, T1);

  const peekFailId = "0123456789abcde8";
  assert.ok("event" in await fx.object(peekFailId).create(peekFailId, scheduledInput(), OFFICER_ID, T0));
  assert.equal((await patch(`events/${peekFailId}`, clearBody, T1)).status, 200);
  fx.entry(peekFailId).failNextPeek = new Error("peek outage");
  const peekEditsBefore = fx.entry(peekFailId).editCalls;
  const peekFail = await patch(`events/${peekFailId}`, clearBody, T2);

  assert.equal(peekFail.status, 503);
  assert.equal(fx.entry(peekFailId).editCalls, peekEditsBefore);

  const leaseErr = new LeaseLost("peek lease lost");

  fx.entry(peekFailId).failNextPeek = leaseErr;
  await assert.rejects(runEffect(fx.env, runEventEdit(fx.env, withDiscordGlobalLimit(fx.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER_ID,
    verifiedMember: actorOf(OFFICER_ID, true),
    eventId: peekFailId,
    version: 1,
    source: "website",
    mode: "settings",
    input: { ...scheduledInput("Release Now"), publishAt: null },
    now: T2,
  })), err => err === leaseErr);

  fx.entry(peekFailId).forwardPeek = false;
  const fallbackWrites = fx.entry(peekFailId).writes;
  const fallbackRes = await patch(`events/${peekFailId}`, clearBody, T2);

  assert.equal(fallbackRes.status, 200);
  assert.equal(fx.entry(peekFailId).writes, fallbackWrites);

  const mismatchOptional = await patch(`events/${peekFailId}`, { ...clearBody, optional: false }, T2);

  assert.equal(mismatchOptional.status, 409);

  const coldId = "0123456789abcde9";
  const coldMatch = await fx.object(coldId).peekClearedPublishEdit(coldId, { ...scheduledInput("Release Now"), publishAt: null }, 1);

  assert.equal(coldMatch, false);
  assert.equal(fx.entry(coldId).nonSelect, 0);
  assert.equal(fx.entry(coldId).db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'").all().map(row => Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }))(row).count)[0], 0);
  assert.equal(await fx.object(peekFailId).peekClearedPublishEdit(coldId, { ...scheduledInput("Release Now"), publishAt: null }, 1), false);
});

const raidSeed = (channelId: string, optional: boolean) => decodeEventInput({
  kind: "raid",
  title: "Synthetic Raid",
  startsAt: STARTS_AT,
  endsAt: ENDS_AT,
  timeZone: "UTC",
  channelId,
  status: "published",
  capacity: 10,
  unofficial: false,
  optional,
  publishAt: null,
  createThread: true,
  reminderMinutes: [],
  options: roleOptions({ tank: 2, healer: 3, dps: 5 }),
});

test("a card move waits for the recovery alarm after delivery fails", async t => {
  const alarmStarted = deferred();
  const releaseAlarm = deferred();
  let failRead = false;
  let delayAlarm = false;

  const fx = await openOwnerFixture(t, {
    beforeSql: () => {
      if (!failRead) return;
      failRead = false;
      throw new Error("delivery read failed");
    },
    beforeAlarm: async () => {
      if (!delayAlarm) return;
      delayAlarm = false;
      alarmStarted.resolve();
      await releaseAlarm.promise;
    },
  });

  const owner = fx.object(EVENT_ID);

  assert.ok("event" in await owner.create(EVENT_ID, raidSeed(OFFICIAL_CHANNEL_ID, true), OFFICER_ID, T0));
  failRead = true;
  delayAlarm = true;
  const failed = assert.rejects(owner.wake(), /delivery read failed/u);

  await alarmStarted.promise;
  const joined = assert.rejects(owner.wake(), /delivery read failed/u);

  try {
    assert.equal(await Promise.race([joined.then(() => "settled"), nextTurn("pending")]), "pending");
    const moving = owner.moveCard(OPTIONAL_CHANNEL_ID, T1, { eventId: EVENT_ID, channelId: OFFICIAL_CHANNEL_ID, optional: true });

    await nextTurn();
    assert.equal((await owner.read())?.channelId, OFFICIAL_CHANNEL_ID);
    releaseAlarm.resolve();
    await Promise.all([failed, joined]);
    const moved = await moving;

    assert.ok("event" in moved);
    assert.equal(moved.event.channelId, OPTIONAL_CHANNEL_ID);
  } finally {
    releaseAlarm.resolve();
  }
});

test("delayed followRaidChannel and in-flight delivery moveCard respect later optional reversals and preserve other callers", async t => {
  const raidDetails = {
    title: "Synthetic Raid",
    description: "",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    size: 10,
    reminder: false,
  };

  const followStarted = deferred();
  const followRelease = deferred();
  let holdFollowChannel = false;

  const raceAFx = await openOwnerFixture(t, {
    onChannels: call => {
      if (holdFollowChannel && call === 3) {
        holdFollowChannel = false;
        followStarted.resolve();

        return followRelease.promise;
      }

      return undefined;
    },
  });

  assert.ok("event" in await raceAFx.object(EVENT_ID).create(EVENT_ID, raidSeed(OFFICIAL_CHANNEL_ID, false), OFFICER_ID, T0));
  raceAFx.entry(EVENT_ID).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${EVENT_ID}:card-posted`);
  const patchA = await makeSurfacePatch(raceAFx, "website", OFFICER_ID, T1);

  holdFollowChannel = true;
  const editAPromise = patchA(`raids/${EVENT_ID}`, { ...raidDetails, optional: true, expectedVersion: 1 }, T1);

  await followStarted.promise;
  assert.equal((await raceAFx.object(EVENT_ID).read())?.version, 2);

  const editB = await patchA(`raids/${EVENT_ID}`, { ...raidDetails, optional: false, expectedVersion: 2 }, T2);

  assert.equal(editB.status, 200);
  followRelease.resolve();
  const editA = await editAPromise;

  assert.equal(editA.status, 200, "Edit A save still stands even though its delayed card move was rejected");
  const afterRaceA = await raceAFx.object(EVENT_ID).read();

  assert.equal(afterRaceA?.channelId, OFFICIAL_CHANNEL_ID, "delayed moveCard must not move raid into optional channel after reversal");
  assert.equal(afterRaceA?.optional, false);
  assert.equal(afterRaceA?.version, 3);
  assert.equal(raceAFx.entry(EVENT_ID).db.prepare("SELECT COUNT(*) AS count FROM event_posts WHERE job_key LIKE 'card-move:%'").all().map(row => Schema.decodeUnknownSync(Schema.Struct({ count: Schema.Finite }))(row).count)[0], 0);
  assert.equal(raceAFx.discordPosts.filter(post => post.channelId === OPTIONAL_CHANNEL_ID).length, 0);

  const deliveryStarted = deferred();
  const deliveryRelease = deferred();
  let holdDelivery = false;

  const raceBFx = await openOwnerFixture(t, {
    onDiscordFetch: (path, method) => {
      if (holdDelivery && path === `/channels/${OFFICIAL_CHANNEL_ID}/messages/600000000000000099` && method === "PATCH") {
        holdDelivery = false;
        deliveryStarted.resolve();

        return deliveryRelease.promise.then(() => undefined);
      }

      return undefined;
    },
  });

  const raceBId = "0123456789abcdf1";
  assert.ok("event" in await raceBFx.object(raceBId).create(raceBId, raidSeed(OFFICIAL_CHANNEL_ID, false), OFFICER_ID, T0));
  raceBFx.entry(raceBId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, ?)").run(`event:${raceBId}:card`, `${OFFICIAL_CHANNEL_ID}:600000000000000099`);
  assert.ok("event" in await raceBFx.object(raceBId).edit(raidSeed(OFFICIAL_CHANNEL_ID, true), 1, T1));

  holdDelivery = true;
  const deliveryPromise = raceBFx.object(raceBId).wake();

  await deliveryStarted.promise;
  const movePromise = raceBFx.object(raceBId).moveCard(OPTIONAL_CHANNEL_ID, T1, { eventId: raceBId, channelId: OFFICIAL_CHANNEL_ID, optional: true });

  await Promise.resolve();
  assert.ok("event" in await raceBFx.object(raceBId).edit(raidSeed(OFFICIAL_CHANNEL_ID, false), 2, T2));
  deliveryRelease.resolve();
  await deliveryPromise;
  const moveResult = await movePromise;

  assert.ok("error" in moveResult && moveResult.status === 409, "moveCard must refuse stale expectation after awaiting delivery");
  const afterRaceB = await raceBFx.object(raceBId).read();

  assert.equal(afterRaceB?.channelId, OFFICIAL_CHANNEL_ID);
  assert.equal(afterRaceB?.optional, false);
  assert.equal(afterRaceB?.version, 3);

  const otherId = "0123456789abcdf2";
  assert.ok("event" in await raceBFx.object(otherId).create(otherId, raidSeed(OFFICIAL_CHANNEL_ID, true), OFFICER_ID, T0));
  const plainMove = await raceBFx.object(otherId).moveCard(OPTIONAL_CHANNEL_ID, T1);

  assert.ok("event" in plainMove && plainMove.event.channelId === OPTIONAL_CHANNEL_ID);

  const benignId = "0123456789abcdf3";
  assert.ok("event" in await raceBFx.object(benignId).create(benignId, raidSeed(OFFICIAL_CHANNEL_ID, true), OFFICER_ID, T0));
  assert.ok("event" in await raceBFx.object(benignId).edit({ ...raidSeed(OFFICIAL_CHANNEL_ID, true), title: "Renamed Optional" }, 1, T1));
  const benignMove = await raceBFx.object(benignId).moveCard(OPTIONAL_CHANNEL_ID, T1, { eventId: benignId, channelId: OFFICIAL_CHANNEL_ID, optional: true });

  assert.ok("event" in benignMove && benignMove.event.channelId === OPTIONAL_CHANNEL_ID && benignMove.event.title === "Renamed Optional");

  const wrongEventMove = await raceBFx.object(benignId).moveCard(OFFICIAL_CHANNEL_ID, T2, { eventId: otherId, channelId: OPTIONAL_CHANNEL_ID, optional: true });

  assert.ok("error" in wrongEventMove && wrongEventMove.status === 409);
  const wrongChannelMove = await raceBFx.object(benignId).moveCard(OFFICIAL_CHANNEL_ID, T2, { eventId: benignId, channelId: OFFICIAL_CHANNEL_ID, optional: true });

  assert.ok("error" in wrongChannelMove && wrongChannelMove.status === 409);
  assert.equal((await raceBFx.object(benignId).read())?.channelId, OPTIONAL_CHANNEL_ID);

  const revId = "0123456789abcdf4";
  const revStarted = deferred();
  const revRelease = deferred();
  let holdRev = false;

  const revFx = await openOwnerFixture(t, {
    onChannels: call => {
      if (holdRev && call === 3) {
        holdRev = false;
        revStarted.resolve();

        return revRelease.promise;
      }

      return undefined;
    },
  });

  assert.ok("event" in await revFx.object(revId).create(revId, raidSeed(OPTIONAL_CHANNEL_ID, true), OFFICER_ID, T0));
  revFx.entry(revId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, '1')").run(`event:${revId}:card-posted`);
  const revPatch = await makeSurfacePatch(revFx, "activity", OFFICER_ID, T1);

  holdRev = true;
  const revAPromise = revPatch(`raids/${revId}`, { ...raidDetails, optional: false, expectedVersion: 1 }, T1);

  await revStarted.promise;
  assert.equal((await revPatch(`raids/${revId}`, { ...raidDetails, optional: true, expectedVersion: 2 }, T2)).status, 200);
  revRelease.resolve();
  assert.equal((await revAPromise).status, 200);
  assert.equal((await revFx.object(revId).read())?.channelId, OPTIONAL_CHANNEL_ID);

  const cancelId = "0123456789abcdf5";
  const cancelStarted = deferred();
  const cancelRelease = deferred();
  let holdCancel = false;

  const cancelFx = await openOwnerFixture(t, {
    onDiscordFetch: (path, method) => {
      if (holdCancel && path === `/channels/${OFFICIAL_CHANNEL_ID}/messages/600000000000000098` && method === "PATCH") {
        holdCancel = false;
        cancelStarted.resolve();

        return cancelRelease.promise.then(() => undefined);
      }

      return undefined;
    },
  });

  assert.ok("event" in await cancelFx.object(cancelId).create(cancelId, raidSeed(OFFICIAL_CHANNEL_ID, true), OFFICER_ID, T0));
  cancelFx.entry(cancelId).db.prepare("INSERT OR REPLACE INTO event_posts (job_key, result_ref) VALUES (?, ?)").run(`event:${cancelId}:card`, `${OFFICIAL_CHANNEL_ID}:600000000000000098`);
  holdCancel = true;
  const cancelDelivery = cancelFx.object(cancelId).wake();

  await cancelStarted.promise;
  const cancelMovePromise = cancelFx.object(cancelId).moveCard(OPTIONAL_CHANNEL_ID, T1);

  await Promise.resolve();
  assert.ok("event" in await cancelFx.object(cancelId).transition("cancelled", T2));
  cancelRelease.resolve();
  await cancelDelivery;
  const cancelMove = await cancelMovePromise;

  assert.ok("error" in cancelMove && cancelMove.status === 409);
  assert.equal((await cancelFx.object(cancelId).read())?.channelId, OFFICIAL_CHANNEL_ID);
});

test("eventEdit validates trusted operations, peeks after access checks before cancelled/time/preparation, and settles replays and conflicts", async () => {
  const operation: EventEditOperation = { id: "addon:cmd-edit-op-1", digest: "a".repeat(64) };
  const payload = { eventId: EVENT_ID, version: 3, title: "Updated" };

  const receipt: EditReceipt = {
    outcome: "applied",
    eventId: EVENT_ID,
    eventVersion: 4,
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
  };

  const latest: EventEditSnapshot = baseSnapshot({
    version: 5,
    status: "cancelled",
    title: "Later Title",
  });

  const smuggled = buildPureServices();
  const smuggledRes = await run(eventEdit, { ...payload, operation }, smuggled.services);

  assert.ok(Result.isFailure(smuggledRes) && smuggledRes.failure instanceof InvalidInput);
  assert.deepEqual(smuggled.calls, []);

  for (const badOperation of [
    { id: "addon:", digest: "a".repeat(64) },
    { id: "chat:cmd-1", digest: "a".repeat(64) },
    { id: "", digest: "a".repeat(64) },
    { id: " addon:cmd-1", digest: "a".repeat(64) },
    { id: "addon:cmd-1 ", digest: "a".repeat(64) },
    { id: "a".repeat(161), digest: "a".repeat(64) },
    { id: "addon:cmd-1", digest: "" },
    { id: "addon:cmd-1", digest: " abc" },
    { id: "addon:cmd-1", digest: "b".repeat(129) },
  ]) {
    const ctx = buildPureServices({ request: { source: "guild_run", mode: "run", operation: badOperation } });

    await assert.rejects(run(eventEdit, payload, ctx.services), /operation identity is invalid/u);
    assert.deepEqual(ctx.calls, []);
  }

  const denied = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    authorize: () => Effect.fail(new EventEditDenied({ status: 403, reason: "not_allowed", message: "denied" })),
    peekOperation: () => Effect.succeed({ event: latest, receipt, replayed: true }),
  });

  const deniedRes = await run(eventEdit, payload, denied.services);

  assert.ok(Result.isFailure(deniedRes) && !(deniedRes.failure instanceof InvalidInput) && deniedRes.failure.outcome === "refused");
  assert.deepEqual(denied.calls, ["authorize"]);

  const raidDenied = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    actor: actorOf(ORGANIZER_ID, false),
    event: baseSnapshot({ kind: "raid", unofficial: false }),
    peekOperation: () => Effect.succeed({ event: latest, receipt, replayed: true }),
  });

  const raidDeniedRes = await run(eventEdit, payload, raidDenied.services);

  assert.ok(Result.isFailure(raidDeniedRes) && !(raidDeniedRes.failure instanceof InvalidInput) && raidDeniedRes.failure.outcome === "refused");
  assert.equal(raidDeniedRes.failure.reason, "not_allowed");
  assert.deepEqual(raidDenied.calls, ["authorize"]);

  const replayed = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    now: ENDS_AT,
    event: latest,
    peekOperation: () => Effect.succeed({ event: latest, receipt, replayed: true }),
  });

  const replayedRes = await run(eventEdit, payload, replayed.services);

  assert.ok(Result.isSuccess(replayedRes));
  assert.deepEqual(replayedRes.success, {
    outcome: "edited",
    eventId: EVENT_ID,
    source: "guild_run",
    version: 5,
    kind: "dungeon",
    title: "Later Title",
    unofficial: false,
    optional: false,
    publishAt: null,
  });
  assert.deepEqual(replayed.calls, ["authorize", "peekOperation"]);
  assert.deepEqual(replayed.peekCalls, [{ eventId: EVENT_ID, memberId: ORGANIZER_ID, operation }]);

  const unavailable = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    peekOperation: () => Effect.fail(new EventEditEvidenceUnavailable({ reason: "replay", message: "The event edit could not be checked. Try again." })),
  });

  const unavailableRes = await run(eventEdit, payload, unavailable.services);

  assert.ok(Result.isFailure(unavailableRes) && !(unavailableRes.failure instanceof InvalidInput));
  assert.equal(unavailableRes.failure.outcome, "unavailable_evidence");
  assert.deepEqual(unavailable.calls, ["authorize", "peekOperation"]);

  const conflictChange: EventEditChange = { error: "This command id was used for another command.", status: 409, conflict: "key_conflict" };

  const peekConflict = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    peekOperation: () => Effect.succeed(conflictChange),
  });

  const peekConflictRes = await run(eventEdit, payload, peekConflict.services);

  assert.ok(Result.isFailure(peekConflictRes) && !(peekConflictRes.failure instanceof InvalidInput));
  assert.deepEqual(peekConflictRes.failure, {
    outcome: "refused",
    eventId: EVENT_ID,
    source: "guild_run",
    reason: "key_conflict",
    status: 409,
    message: "This command id was used for another command.",
  });
  assert.deepEqual(peekConflict.calls, ["authorize", "peekOperation"]);

  const writeConflict = buildPureServices({
    request: { source: "guild_run", mode: "run", operation },
    peekOperation: () => Effect.succeed(null),
    edit: () => Effect.succeed(conflictChange),
  });

  const writeConflictRes = await run(eventEdit, payload, writeConflict.services);

  assert.ok(Result.isFailure(writeConflictRes) && !(writeConflictRes.failure instanceof InvalidInput) && writeConflictRes.failure.outcome === "refused");
  assert.equal(writeConflictRes.failure.reason, "key_conflict");
  assert.equal(writeConflictRes.failure.status, 409);
  assert.deepEqual(writeConflict.calls, ["authorize", "peekOperation", "prepare", "checkSettings", "edit"]);
  assert.equal(writeConflict.editCalls[0]?.memberId, ORGANIZER_ID);
  assert.deepEqual(writeConflict.editCalls[0]?.operation, operation);

  await assert.rejects(
    run(eventEdit, payload, buildPureServices({ request: { source: "guild_run", mode: "run", operation }, peekOperation: () => Effect.succeed({ event: latest }) }).services),
    /non-replayed decision/u,
  );
  await assert.rejects(
    run(eventEdit, payload, buildPureServices({ request: { source: "guild_run", mode: "run", operation }, peekOperation: () => Effect.succeed({ event: latest, replayed: true }) }).services),
    /non-replayed decision/u,
  );
  await assert.rejects(
    run(eventEdit, payload, buildPureServices({ request: { source: "guild_run", mode: "run", operation }, edit: () => Effect.succeed({ event: latest, replayed: true }) }).services),
    /replay without a receipt/u,
  );
  await assert.rejects(
    run(eventEdit, payload, buildPureServices({
      request: { source: "guild_run", mode: "run", operation },
      peekOperation: () => Effect.succeed({ event: latest, receipt: { ...receipt, eventId: "0000000000000000" }, replayed: true }),
    }).services),
    /receipt for a different event/u,
  );

  const unkeyed = buildPureServices();
  const unkeyedRes = await run(eventEdit, payload, unkeyed.services);

  assert.ok(Result.isSuccess(unkeyedRes));
  assert.deepEqual(unkeyed.calls, ["authorize", "prepare", "checkSettings", "edit"]);
  assert.equal("memberId" in (unkeyed.editCalls[0] ?? {}), false);
  assert.equal("operation" in (unkeyed.editCalls[0] ?? {}), false);

  const withoutPeek = buildPureServices({ request: { source: "guild_run", mode: "run", operation }, omitPeekOperation: true });
  const withoutPeekRes = await run(eventEdit, payload, withoutPeek.services);

  assert.ok(Result.isSuccess(withoutPeekRes));
  assert.deepEqual(withoutPeek.calls, ["authorize", "prepare", "checkSettings", "edit"]);
  assert.equal(withoutPeek.editCalls[0]?.memberId, ORGANIZER_ID);
  assert.deepEqual(withoutPeek.editCalls[0]?.operation, operation);
});

test("runEventEdit keyed guild_run edits replay across restart and later changes, skip followRaidChannel on replay, and preserve unkeyed calls", async t => {
  const op1: EventEditOperation = { id: "addon:cmd-edit-0001", digest: "1".repeat(64) };
  const op1Conflict: EventEditOperation = { id: "addon:cmd-edit-0001", digest: "2".repeat(64) };

  const request = {
    source: "guild_run",
    memberId: ORGANIZER_ID,
    eventId: EVENT_ID,
    version: 1,
    now: T1,
    operation: op1,
  } as const;

  const organizer = { ...request, verifiedMember: actorOf(ORGANIZER_ID) };
  const officer = { ...request, memberId: OFFICER_ID, verifiedMember: actorOf(OFFICER_ID, true) };
  const optionalRaid = { ...officer, change: { optional: true } };

  const unkeyed = createFixture({ kind: "dungeon" });

  t.after(() => unkeyed.close());

  const unkeyedRes = await runEffect(unkeyed.env, runEventEdit(unkeyed.env, withDiscordGlobalLimit(unkeyed.transport, createDiscordGlobalLimit()), { ...organizer, operation: undefined, change: { title: "Unkeyed" } }));

  assert.equal(unkeyedRes.kind, "applied");
  assert.equal(unkeyed.counts().peekEditCount, 0);
  assert.equal(unkeyed.editArgs[0]?.argCount, 3);
  assert.equal(unkeyed.editArgs[0]?.options, undefined);

  const keyed = createFixture({ kind: "dungeon" });

  t.after(() => keyed.close());

  const first = await runEffect(keyed.env, runEventEdit(keyed.env, withDiscordGlobalLimit(keyed.transport, createDiscordGlobalLimit()), { ...organizer, change: { title: "First" } }));

  assert.equal(first.kind, "applied");
  assert.equal(first.decision.outcome, "edited");
  assert.equal(keyed.counts().peekEditCount, 1);
  assert.deepEqual(keyed.peekEditArgs[0], { eventId: EVENT_ID, operation: { memberId: ORGANIZER_ID, ...op1 } });
  assert.equal(keyed.editArgs[0]?.argCount, 4);
  assert.deepEqual(keyed.editArgs[0]?.options, { operation: { memberId: ORGANIZER_ID, ...op1 } });

  const conflict = await runEffect(keyed.env, runEventEdit(keyed.env, withDiscordGlobalLimit(keyed.transport, createDiscordGlobalLimit()), { ...organizer, now: T2, operation: op1Conflict, change: { title: "Different" } }));

  assert.equal(conflict.kind, "refused");
  assert.equal(conflict.decision.reason, "key_conflict");
  assert.equal(conflict.decision.status, 409);
  assert.equal(keyed.counts().editCount, 1);
  assert.equal(keyed.current().title, "First");

  const officerSameKey = await runEffect(keyed.env, runEventEdit(keyed.env, withDiscordGlobalLimit(keyed.transport, createDiscordGlobalLimit()), { ...officer, version: 2, now: T2, change: { title: "Officer Edit" } }));

  assert.equal(officerSameKey.kind, "applied");
  assert.equal(keyed.current().version, 3);
  assert.equal(keyed.current().title, "Officer Edit");

  const revoked = createFixture({ kind: "dungeon", memberStatus: new Map([[ORGANIZER_ID, 404]]) });

  t.after(() => revoked.close());

  const revokedRes = await runEffect(revoked.env, runEventEdit(revoked.env, withDiscordGlobalLimit(revoked.transport, createDiscordGlobalLimit()), { ...request, change: { title: "Blocked" } }));

  assert.equal(revokedRes.kind, "refused");
  assert.equal(revokedRes.decision.status, 403);
  assert.equal(revoked.counts().peekEditCount, 0);

  const hidden = createFixture({ kind: "dungeon", channelVisible: false });

  t.after(() => hidden.close());

  const hiddenRes = await runEffect(hidden.env, runEventEdit(hidden.env, withDiscordGlobalLimit(hidden.transport, createDiscordGlobalLimit()), { ...organizer, change: { title: "Hidden" } }));

  assert.equal(hiddenRes.kind, "refused");
  assert.equal(hiddenRes.decision.status, 404);
  assert.equal(hidden.counts().peekEditCount, 0);

  const raid = createFixture({ kind: "raid", creatorId: OFFICER_ID, channelId: OFFICIAL_CHANNEL_ID, optionalRaidsChannelId: OPTIONAL_CHANNEL_ID, cardPosted: true });

  t.after(() => raid.close());

  const raidSaved = await runEffect(raid.env, runEventEdit(raid.env, withDiscordGlobalLimit(raid.transport, createDiscordGlobalLimit()), optionalRaid));

  assert.equal(raidSaved.kind, "applied");
  assert.equal(raid.counts().moveCount, 1);
  assert.equal(raidSaved.event.version, 3);
  assert.equal(raidSaved.decision.version, 3);

  raid.store.moveChannel(OFFICIAL_CHANNEL_ID, T2);
  const channelsBeforeReplay = raid.counts().channelCalls;

  const raidReplay = await runEffect(raid.env, runEventEdit(raid.env, withDiscordGlobalLimit(raid.transport, createDiscordGlobalLimit()), { ...optionalRaid, now: T2 }));

  assert.equal(raidReplay.kind, "applied");
  assert.equal(raid.counts().moveCount, 1, "peek replay must skip followRaidChannel");
  assert.equal(raid.counts().editCount, 1);
  assert.equal(raid.counts().channelCalls, channelsBeforeReplay + 2, "only managedRun channel checks run on replay");

  const raceReplay = createFixture({
    kind: "raid",
    creatorId: OFFICER_ID,
    channelId: OFFICIAL_CHANNEL_ID,
    optionalRaidsChannelId: OPTIONAL_CHANNEL_ID,
    cardPosted: true,
    beforePeekEdit: (store, operation) => {
      const committed = store.edit(raidSeed(OFFICIAL_CHANNEL_ID, true), 1, T1, { editOperation: operation });

      assert.ok("event" in committed);

      return null;
    },
  });

  t.after(() => raceReplay.close());

  const raceReplayRes = await runEffect(raceReplay.env, runEventEdit(raceReplay.env, withDiscordGlobalLimit(raceReplay.transport, createDiscordGlobalLimit()), optionalRaid));

  assert.equal(raceReplayRes.kind, "applied");
  assert.equal(raceReplay.counts().editCount, 1);
  assert.equal(raceReplay.counts().moveCount, 0, "write-time replay must skip followRaidChannel");

  const raceConflict = createFixture({
    kind: "dungeon",
    beforePeekEdit: (store, operation) => {
      const current = store.read();

      assert.ok(current !== null);

      const committed = store.edit(decodeEventInputStripped({ ...current, title: "Raced" }), 1, T1, {
        editOperation: { memberId: operation.memberId, id: operation.id, digest: op1.digest },
      });

      assert.ok("event" in committed);

      return null;
    },
  });

  t.after(() => raceConflict.close());

  const raceConflictRes = await runEffect(raceConflict.env, runEventEdit(raceConflict.env, withDiscordGlobalLimit(raceConflict.transport, createDiscordGlobalLimit()), { ...organizer, operation: op1Conflict, change: { title: "Conflicting" } }));

  assert.equal(raceConflictRes.kind, "refused");
  assert.equal(raceConflictRes.decision.reason, "key_conflict");
  assert.equal(raceConflictRes.decision.status, 409);
  assert.equal(raceConflict.counts().editCount, 1);
  assert.equal(raceConflict.current().title, "Raced");

  const noPeek = createFixture({
    kind: "raid",
    creatorId: OFFICER_ID,
    channelId: OFFICIAL_CHANNEL_ID,
    optionalRaidsChannelId: OPTIONAL_CHANNEL_ID,
    cardPosted: true,
    omitPeekEditOperation: true,
  });

  t.after(() => noPeek.close());
  assert.equal((await runEffect(noPeek.env, runEventEdit(noPeek.env, withDiscordGlobalLimit(noPeek.transport, createDiscordGlobalLimit()), optionalRaid))).kind, "applied");
  assert.equal(noPeek.counts().moveCount, 1);
  noPeek.store.moveChannel(OFFICIAL_CHANNEL_ID, T2);
  assert.ok("event" in noPeek.store.edit(raidSeed(OFFICIAL_CHANNEL_ID, false), noPeek.current().version, T2));

  const noPeekReplay = await runEffect(noPeek.env, runEventEdit(noPeek.env, withDiscordGlobalLimit(noPeek.transport, createDiscordGlobalLimit()), { ...optionalRaid, now: T2 }));

  assert.equal(noPeekReplay.kind, "applied");
  assert.equal(noPeek.counts().moveCount, 1, "replay without peekEditOperation must skip followRaidChannel");
  assert.equal(noPeek.current().optional, false);

  const peekErr = new Error("peek outage");
  const peekFault = createFixture({ kind: "dungeon", failPeekEdit: () => peekErr });

  t.after(() => peekFault.close());

  const peekFaultRes = await runEffect(peekFault.env, runEventEdit(peekFault.env, withDiscordGlobalLimit(peekFault.transport, createDiscordGlobalLimit()), { ...organizer, change: { title: "X" } }));

  assert.equal(peekFaultRes.kind, "unavailable_evidence");
  assert.equal(peekFaultRes.cause, peekErr);
  assert.equal(peekFault.counts().editCount, 0);

  const leaseErr = new LeaseLost("peek lease lost");
  const leaseFault = createFixture({ kind: "dungeon", failPeekEdit: () => leaseErr });

  t.after(() => leaseFault.close());
  await assert.rejects(runEffect(leaseFault.env, runEventEdit(leaseFault.env, withDiscordGlobalLimit(leaseFault.transport, createDiscordGlobalLimit()), { ...organizer, change: { title: "X" } })), err => err === leaseErr);

  const fx = await openOwnerFixture(t);

  const dungeonInput = decodeEventInput({
    kind: "dungeon",
    title: "Original Dungeon",
    startsAt: STARTS_AT,
    endsAt: ENDS_AT,
    timeZone: "UTC",
    channelId: LFG_CHANNEL_ID,
    status: "published",
    capacity: 5,
    createThread: true,
    reminderMinutes: [],
    options: dungeonOptions,
  });

  assert.ok("event" in await fx.object(EVENT_ID).create(EVENT_ID, dungeonInput, ORGANIZER_ID, T0));
  fx.entry(EVENT_ID).dropNextEdit = true;

  const lost = await runEffect(fx.env, runEventEdit(fx.env, withDiscordGlobalLimit(fx.transport, createDiscordGlobalLimit()), { ...organizer, change: { title: "First Title" } }));

  assert.equal(lost.kind, "unknown_commit");
  assert.ok("event" in await fx.object(EVENT_ID).edit({ ...dungeonInput, title: "Second Title" }, 2, T2));
  assert.ok("event" in await fx.object(EVENT_ID).transition("cancelled", T2));
  fx.restart(EVENT_ID);
  const editsBefore = fx.entry(EVENT_ID).editCalls;

  const afterRestart = await runEffect(fx.env, runEventEdit(fx.env, withDiscordGlobalLimit(fx.transport, createDiscordGlobalLimit()), { ...organizer, now: ENDS_AT, change: { title: "First Title" } }));

  assert.equal(afterRestart.kind, "applied");
  assert.equal(afterRestart.decision.outcome, "edited");
  assert.equal(afterRestart.event.title, "Second Title");
  assert.equal(afterRestart.event.status, "cancelled");
  assert.equal(fx.entry(EVENT_ID).editCalls, editsBefore);
  assert.ok(fx.entry(EVENT_ID).peekEditCalls >= 2);
});
