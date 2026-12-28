import { deferred } from "./away-fixture.ts";
import { OFFICER, OFFICER_ROLE, FUTURE_START, FUTURE_END, EVENTS_CHANNEL, makeActor, officerWebsiteRequest, generalInput, eventSessions } from "./event-create-fixture.ts";
import { setEventLeaseClock } from "./event-lease-clock.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { openFixture } from "./core/addon-fixture.ts";
import { handleCalendarRequest } from "../src/addon-calendar.ts";
import { eventTools } from "../src/agent-events.ts";
import { applicationDigest } from "../src/application-security.ts";
import { LeaseLost } from "../src/capabilities/lease.ts";
import { InvalidInput, RequestTime } from "../src/capabilities/contract.ts";
import {
  EVENT_CREATE_SOURCES,
  EventCreateAccess,
  EventCreateCommitUnknown,
  EventCreateDenied,
  EventCreateEvidenceUnavailable,
  EventCreatePartialCommit,
  EventCreateReplyLost,
  EventCreateRequest,
  channelRefusalMessage,
  eventCreate,
  eventCreateContract,
  eventCreateOccurrenceId,
  eventCreateSeriesId,
  eventCreateSeriesOccurrenceId,
  resolveRaidChannelName,
  selectRunChannel,
  type AuthorizedEventCreate,
  type EventCreateChannelConfig,
  type EventCreateSnapshot,
  type EventCreateSource,
} from "../src/capabilities/event-create.ts";
import type { CommandContext, CommandEnv } from "../src/command-context.ts";
import { openDungeonForm } from "../src/dungeon-form.ts";
import { prepareActivityRequest } from "../src/events-activity.ts";
import { handleEventStoreCause } from "../src/events-access.ts";
import { loadEventCreateChannels, runEventCreate, type EventCreateEnv } from "../src/events-create-action.ts";
import { D1Failed } from "../src/stores/d1.ts";
import { dungeonOptions, decodeEventInput, roleOptions, type EventChange, type EventInput, type GuildEvent } from "../src/events-domain.ts";
import type { EventNamespace, EventObjectStub } from "../src/events-object.ts";
import { EventStore } from "../src/events-store.ts";
import {
  createGuildRun,
  prepareDungeonComponent,
  handleEventApi,
  handleEventCommand,
  handleEventRequest,
  type EventAppEnv,
} from "../src/events.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { run as runEffect, type WithDb, type WithDbContext, runPrepared, invokeCapability as invoke, runCapability as run, runPure } from "./run-effect.ts";

import { runStoreSignupWithProjection, sqliteEventSql } from "./event-store-fixture.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { effectTools } from "./bound-tools.ts";

const NOW = "2026-11-02T18:00:00.000Z";

const GUILD = "200000000000000001";

const BOT = "100000000000000001";

const MEMBER = "400000000000000011";

const OTHER_MEMBER = "400000000000000012";

const OUTSIDER = "400000000000000077";

const OWNER = "400000000000000099";

const LFG_CHANNEL = "300000000000000001";

const RAID_CHANNEL = "300000000000000002";

const OPTIONAL_CHANNEL = "300000000000000003";

const PRIVATE_CHANNEL = "300000000000000005";

const BOT_ROLE = "600000000000000002";

const MEMBER_ROLE = "600000000000000003";

const ASSIGNABLE_ROLE = "600000000000000004";

const TEMP_PREFIX_ROLE = "600000000000000005";

const SECRET = "synthetic-event-create-secret-over-32-chars";

const MANAGE_ROLES_PERMISSIONS = String([10n, 11n, 14n, 16n, 28n, 34n, 35n, 38n].reduce((mask, bit) => mask | (1n << bit), 0n));

const VIEW_ONLY_PERMISSIONS = String((1n << 10n) | (1n << 16n));

const errorBodySchema = Schema.Struct({ error: Schema.String });

const eventBodySchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["general", "dungeon", "battleground", "raid"]),
  title: Schema.String,
  channelId: Schema.String,
  creatorId: Schema.String,
  organizerName: Schema.optional(Schema.NullOr(Schema.String)),
  unofficial: Schema.Boolean,
  optional: Schema.optional(Schema.Boolean),
  seriesId: Schema.optional(Schema.String),
  status: Schema.Literals(["draft", "published", "cancelled"]),
  version: positiveInt,
  capacity: Schema.NullOr(Schema.Finite),
});

const interactionReplySchema = Schema.Struct({
  data: Schema.Struct({ content: Schema.optional(Schema.String), custom_id: Schema.optional(Schema.String) }),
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
  where: Schema.optional(Schema.String),
  run: Schema.optional(Schema.Struct({ eventId: Schema.String, title: Schema.String, kind: Schema.String })),
});

const initialInputRowSchema = Schema.Struct({ initial_input: Schema.String });

function snowflakeAt(iso: string): string {
  return String((BigInt(Date.parse(iso)) - 1420070400000n) << 22n | 1n);
}

function dungeonInput(overrides: Partial<EventInput> = {}): EventInput {
  return decodeEventInput({
    kind: "dungeon",
    title: "Deadmines",
    description: "Synthetic dungeon",
    startsAt: FUTURE_START,
    endsAt: FUTURE_END,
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
    ...overrides,
  });
}

function makeServices(
  authorize: () => Effect.Effect<AuthorizedEventCreate, EventCreateDenied | EventCreateEvidenceUnavailable>,
  options: {
    readonly source?: EventCreateSource;
    readonly requireOfficer?: boolean;
    readonly channelConfig?: EventCreateChannelConfig;
    readonly now?: string;
  } = {},
) {
  return Context.make(EventCreateRequest, {
    source: options.source ?? "website",
    requireOfficer: options.requireOfficer ?? false,
    channelConfig: options.channelConfig ?? { officialRaidsChannelId: RAID_CHANNEL, optionalRaidsChannelId: OPTIONAL_CHANNEL },
  }).pipe(
    Context.add(RequestTime, { now: options.now ?? NOW }),
    Context.add(EventCreateAccess, { authorize }),
  );
}

interface HarnessHooks {
  onGetByName?: ((name: string) => void) | undefined;
  onCreate?: ((id: string, input: EventInput, creatorId: string, now: string, seriesId: string | undefined, commit: () => EventChange) => Promise<EventChange> | EventChange) | undefined;
  onRead?: ((id: string, read: () => GuildEvent | null) => Promise<GuildEvent | null> | GuildEvent | null) | undefined;
}

interface HarnessCounts {
  channelFetches: number;
  roleFetches: number;
  readonly createCalls: string[];
  readonly readCalls: string[];
}

interface HarnessState {
  membershipStatus: number;
  channelsFail: boolean | "lease";
  rolesFail: boolean | "lease";
}

async function openHarness(options: { readonly optionalRaidsChannelId?: string | undefined } = {}) {
  const fixture = await openFixture();
  const { database, d1 } = fixture;

  setEventLeaseClock(database, () => Date.parse(NOW));

  for (const [id, name, rank] of [
    [OFFICER, "Officer One", "officer"],
    [MEMBER, "Member One", "raider"],
    [OTHER_MEMBER, "Member Two", "raider"],
  ] as const) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, ?, '[]', ?)").run(id, name, rank, "2026-01-01T00:00:00.000Z");
  }

  const stores = new Map<string, { readonly database: DatabaseSync; readonly store: EventStore }>();
  const hooks: HarnessHooks = {};

  const counts: HarnessCounts = {
    channelFetches: 0,
    roleFetches: 0,
    createCalls: [],
    readCalls: [],
  };

  const state: HarnessState = {
    membershipStatus: 200,
    channelsFail: false,
    rolesFail: false,
  };

  const ensureStore = (id: string) => {
    const existing = stores.get(id);

    if (existing !== undefined) return existing;
    const storeDb = new DatabaseSync(":memory:");
    const entry = { database: storeDb, store: new EventStore(sqliteEventSql(storeDb)) };

    stores.set(id, entry);

    return entry;
  };

  const objects: EventNamespace = {
    getByName(name): EventObjectStub {
      hooks.onGetByName?.(name);

      return {
        async create(id, input, creatorId, now, seriesId) {
          counts.createCalls.push(id);
          const commit = () => ensureStore(id).store.create(id, input, creatorId, now, seriesId);

          return hooks.onCreate === undefined ? commit() : hooks.onCreate(id, input, creatorId, now, seriesId, commit);
        },
        peekCreate: async (id, input, creatorId, seriesId) => stores.get(name)?.store.peekCreate(id, input, creatorId, seriesId) ?? null,
        async read() {
          counts.readCalls.push(name);
          const read = () => stores.get(name)?.store.read() ?? null;

          return hooks.onRead === undefined ? read() : hooks.onRead(name, read);
        },
        signup: (memberId, displayName, optionId, now, roles = [], reason, callOptions) => (
          runStoreSignupWithProjection(ensureStore(name).store, d1, memberId, displayName, optionId, now, roles, reason, callOptions)
        ),
        edit: async (input, version, now) => ensureStore(name).store.edit(input, version, now),
        transition: async (status, now, expectedVersion) => ensureStore(name).store.transition(status, now, expectedVersion),
        wake: async () => undefined,
      };
    },
  };

  const transport: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/guilds/${GUILD}`)) return Response.json({ owner_id: OWNER });

    if (path.endsWith(`/members/${OFFICER}`)) {
      if (state.membershipStatus !== 200) return new Response("unavailable", { status: state.membershipStatus });

      return Response.json({ user: { id: OFFICER, username: "Officer One" }, roles: [OFFICER_ROLE] });
    }

    if (path.endsWith(`/members/${MEMBER}`)) {
      if (state.membershipStatus !== 200) return new Response("unavailable", { status: state.membershipStatus });

      return Response.json({ user: { id: MEMBER, username: "Member One" }, roles: [MEMBER_ROLE] });
    }

    if (path.endsWith(`/members/${OUTSIDER}`)) return new Response(null, { status: 404 });

    if (path.endsWith("/users/@me")) return Response.json({ id: BOT });

    if (path.endsWith(`/members/${BOT}`)) return Response.json({ user: { id: BOT, username: "Bot" }, roles: [BOT_ROLE] });

    if (path.endsWith("/roles")) {
      counts.roleFetches += 1;

      if (state.rolesFail === "lease") throw new LeaseLost("lease lost during role read");

      if (state.rolesFail) throw new Error("Discord roles unavailable");

      return Response.json([
        { id: GUILD, name: "@everyone", permissions: VIEW_ONLY_PERMISSIONS, position: 0, managed: false },
        { id: ASSIGNABLE_ROLE, name: "Raider Ping", permissions: "0", position: 1, managed: false },
        { id: TEMP_PREFIX_ROLE, name: "tiger-event-old", permissions: "0", position: 2, managed: false },
        { id: MEMBER_ROLE, name: "Member", permissions: VIEW_ONLY_PERMISSIONS, position: 3, managed: false },
        { id: OFFICER_ROLE, name: "Officer", permissions: MANAGE_ROLES_PERMISSIONS, position: 8, managed: false },
        { id: BOT_ROLE, name: "Bot", permissions: MANAGE_ROLES_PERMISSIONS, position: 10, managed: false },
      ]);
    }

    if (path.endsWith("/channels")) {
      counts.channelFetches += 1;

      if (state.channelsFail === "lease") throw new LeaseLost("lease lost during channel read");

      if (state.channelsFail) throw new Error("Discord channels unavailable");

      return Response.json([
        { id: LFG_CHANNEL, guild_id: GUILD, name: "lfg", type: 0, permission_overwrites: [] },
        { id: RAID_CHANNEL, guild_id: GUILD, name: "official-raids", type: 0, permission_overwrites: [] },
        { id: OPTIONAL_CHANNEL, guild_id: GUILD, name: "optional-raids", type: 0, permission_overwrites: [] },
        { id: EVENTS_CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] },
      ]);
    }

    if (path.endsWith(`/channels/${EVENTS_CHANNEL}`)) {
      return Response.json({ id: EVENTS_CHANNEL, guild_id: GUILD, name: "events", type: 0, permission_overwrites: [] });
    }

    throw new Error(`Unexpected Discord path: ${path}`);
  };

  const baseFields = {
    DB: d1,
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
    ASSETS: { async fetch() { throw new Error("No static assets in test."); } },
  };

  const baseEnv: WithDb<EventAppEnv> = options.optionalRaidsChannelId === undefined
    ? baseFields
    : { ...baseFields, DISCORD_OPTIONAL_RAIDS_CHANNEL_ID: options.optionalRaidsChannelId };

  const commandEnv: WithDb<CommandEnv> = {
    ...baseEnv,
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

  const commandContext: WithDbContext<CommandContext> = {
    env: commandEnv,
    context: { waitUntil() { return undefined; } },
    transport: withDiscordGlobalLimit(transport, createDiscordGlobalLimit()),
    now: NOW,
  };

  const installKey = async (memberId: string) => (await fixture.memberInstall(memberId)).update_key;

  const close = () => {
    for (const entry of stores.values()) entry.database.close();
    database.close();
  };

  return { database, d1, env: baseEnv, commandContext, transport, stores, hooks, counts, state, installKey, ...eventSessions(database, SECRET), close };
}

test("event-create capability stays independent, keeps metadata, removes inline decision, and matches applicationDigest", async () => {
  const source = readFileSync(new URL("../src/capabilities/event-create.ts", import.meta.url), "utf8");
  const specifiers = Array.from(source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["'];/gmu), match => match[1] ?? "");

  assert.ok(specifiers.length > 0);

  for (const specifier of specifiers) {
    assert.ok(!specifier.startsWith("..") || (specifier.startsWith("../domain/") && !specifier.includes("/../")), `must not import outside capabilities/: ${specifier}`);
    assert.ok(!specifier.startsWith("cloudflare:") && !specifier.startsWith("node:") && !specifier.startsWith("@sentry/"), `must stay runtime-independent: ${specifier}`);
  }

  assert.equal(eventCreateContract.name, "event_create");
  assert.deepEqual(EVENT_CREATE_SOURCES, ["website", "activity", "command", "addon", "chat"]);
  assert.deepEqual(eventCreateContract.annotations, { readOnly: false, destructive: false, idempotent: true, openWorld: false });

  const keys = ["simple-key-123456", `chat:req-1:${JSON.stringify({ title: "Naxx 🔥", notes: "a b" })}`, "addon:cmd-42"];

  for (const key of keys) {
    for (const index of [0, 1, 12]) {
      assert.equal(await eventCreateOccurrenceId(OFFICER, key, index), (await applicationDigest(`event:${OFFICER}:${key}:${index}`)).slice(0, 16));
    }

    const seriesId = await eventCreateSeriesId(OFFICER, key);

    assert.equal(seriesId, (await applicationDigest(`event-series:${OFFICER}:${key}`)).slice(0, 16));
    assert.equal(await eventCreateSeriesOccurrenceId(seriesId, 0), (await applicationDigest(`event-series:${seriesId}:0`)).slice(0, 16));
  }

  await assert.rejects(eventCreateOccurrenceId(OFFICER, "k", -1), RangeError);
  await assert.rejects(eventCreateOccurrenceId(OFFICER, "k", 1.5), RangeError);
  await assert.rejects(eventCreateSeriesOccurrenceId("0123456789abcdef", -1), RangeError);
});

test("eventCreate rejects invalid shapes, excess fields, and illegal domain combinations before authorize", async () => {
  let authorizeCalls = 0;

  const services = makeServices(() => {
    authorizeCalls += 1;

    return Effect.die(new Error("authorize must not run"));
  });

  const valid = {
    key: "req-key-12345678",
    kind: "general" as const,
    unofficial: false,
    optional: false,
    startsAt: FUTURE_START,
    channelId: EVENTS_CHANNEL,
    weekly: null,
  };

  const invalidInputs: readonly Schema.Json[] = [
    {},
    { ...valid, key: "" },
    { ...valid, key: "   " },
    { ...valid, kind: "arena" },
    { ...valid, startsAt: "not-a-date" },
    { ...valid, channelId: "123" },
    { ...valid, weekly: { until: "2026/12/01" } },
    { ...valid, memberId: OFFICER },
    { ...valid, source: "chat" },
    { ...valid, now: NOW },
    { ...valid, canManage: true },
    { ...valid, requireOfficer: false },
    { ...valid, extra: true },
  ];

  for (const raw of invalidInputs) {
    const result = await run(eventCreate, raw, services);

    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof InvalidInput, `expected InvalidInput for ${JSON.stringify(raw)}`);
  }

  const illegalInputs = [
    { ...valid, kind: "dungeon" as const, unofficial: true },
    { ...valid, kind: "dungeon" as const, optional: true },
    { ...valid, kind: "raid" as const, unofficial: true, optional: true },
    { ...valid, kind: "raid" as const, unofficial: true, weekly: { until: null } },
    { ...valid, kind: "general" as const, weekly: { until: null } },
    { ...valid, kind: "raid" as const, weekly: { until: "2026-02-31" } },
    { ...valid, startsAt: "2026-99-99T00:00:00.000Z" },
  ];

  for (const input of illegalInputs) {
    const decision = await invoke(eventCreate, input, services);

    assert.equal(decision.outcome, "refused");
    assert.equal(decision.status, 400);
  }

  assert.equal(authorizeCalls, 0);
});

test("eventCreate distinguishes reply loss on single and partial occurrence creation and dies on invalid snapshots", async () => {
  const valid = {
    key: "reply-loss-key-12",
    kind: "general" as const,
    unofficial: false,
    optional: false,
    startsAt: FUTURE_START,
    channelId: EVENTS_CHANNEL,
    weekly: null,
  };

  const id0 = await eventCreateOccurrenceId(OFFICER, valid.key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, valid.key, 1);

  const singleLost = await invoke(eventCreate, valid, makeServices(() => Effect.succeed({
    actor: makeActor(),
    requireOwner: () => Effect.succeed({
      prepareOccurrences: () => Effect.succeed([{ commit: () => Effect.fail(new EventCreateReplyLost({ scope: "occurrence", message: "Reply dropped after save." })) }]),
      startSeries: () => Effect.die(new Error("unused")),
    }),
    loadChannels: () => Effect.succeed([{ id: EVENTS_CHANNEL, name: "events" }]),
    checkSettings: () => Effect.void,
  })));

  assert.deepEqual(singleLost, { outcome: "lost_reply", source: "website", mode: "single", eventId: id0, message: "Reply dropped after save." });

  const partialLost = await invoke(eventCreate, valid, makeServices(() => Effect.succeed({
    actor: makeActor(),
    requireOwner: () => Effect.succeed({
      prepareOccurrences: () => Effect.succeed([
        { commit: (id: string) => Effect.succeed({ event: { id, kind: "general", version: 1, status: "published", channelId: EVENTS_CHANNEL, creatorId: OFFICER } satisfies EventCreateSnapshot }) },
        { commit: () => Effect.fail(new EventCreateReplyLost({ scope: "occurrence", message: "Second reply dropped." })) },
      ]),
      startSeries: () => Effect.die(new Error("unused")),
    }),
    loadChannels: () => Effect.succeed([{ id: EVENTS_CHANNEL, name: "events" }]),
    checkSettings: () => Effect.void,
  })));

  assert.deepEqual(partialLost, {
    outcome: "partial_commit",
    source: "website",
    firstEventId: id0,
    committedEventIds: [id0],
    totalCount: 2,
    failedIndex: 1,
    failedEventId: id1,
    failureKind: "lost_reply",
    message: "Second reply dropped.",
  });

  await assert.rejects(invoke(eventCreate, valid, makeServices(() => Effect.succeed({
    actor: makeActor(),
    requireOwner: () => Effect.succeed({
      prepareOccurrences: () => Effect.succeed([{
        commit: () => Effect.succeed({ event: { id: "ffffffffffffffff", kind: "general", version: 1, status: "published", channelId: EVENTS_CHANNEL, creatorId: OFFICER } }),
      }]),
      startSeries: () => Effect.die(new Error("unused")),
    }),
    loadChannels: () => Effect.succeed([{ id: EVENTS_CHANNEL, name: "events" }]),
    checkSettings: () => Effect.void,
  }))), /different event/u);

  const partialSeriesError = new EventCreatePartialCommit({
    committedEventIds: [id0],
    failedIndex: 1,
    failedEventId: id1,
    failureKind: "unknown_commit",
    message: "Partial series.",
  });

  const partialSeries = await invoke(eventCreate, {
    ...valid,
    kind: "raid",
    channelId: RAID_CHANNEL,
    weekly: { until: null },
  }, makeServices(() => Effect.succeed({
    actor: makeActor(),
    requireOwner: () => Effect.succeed({
      prepareOccurrences: () => Effect.die(new Error("unused")),
      startSeries: () => Effect.fail(partialSeriesError),
    }),
    loadChannels: () => Effect.succeed([{ id: RAID_CHANNEL, name: "official-raids" }]),
    checkSettings: () => Effect.void,
  })));

  assert.equal(partialSeries.outcome, "partial_commit");
  assert.deepEqual(partialSeries.committedEventIds, [id0]);
  assert.equal(partialSeries.failedIndex, 1);

  assert.equal(resolveRaidChannelName(undefined, { unofficial: true }), "lfg");
  assert.equal(resolveRaidChannelName(undefined, { optional: true }), "official-raids");
  assert.equal(resolveRaidChannelName(OPTIONAL_CHANNEL, { optional: true }), "optional-raids");
  assert.equal(selectRunChannel({}, [{ id: RAID_CHANNEL, name: "raid-signups" }], "official-raids"), RAID_CHANNEL);
  assert.equal(channelRefusalMessage("lfg"), "A single #lfg channel with posting access is required.");

  const zeroCommitCheck = new EventCreateCommitUnknown({ scope: "occurrence", message: "ambiguous" });

  assert.ok(Predicate.isTagged(zeroCommitCheck, "EventCreateCommitUnknown"));
});

test("runEventCreate enforces bindings, membership, officer gate, time, channels, settings, and LeaseLost", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());

  const noSecretEnv: WithDb<EventCreateEnv> = { ...h.env, FORM_SECRET: "" };

  const noSecret = await runEffect(noSecretEnv, runEventCreate(noSecretEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput(),
    key: "k-no-secret-1234",
  }));

  assert.deepEqual(noSecret, { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", source: "website", reason: "binding", message: "Events are not available here." } });
  assert.equal(h.counts.channelFetches, 0);

  const noObjectsEnv: WithDb<EventCreateEnv> = { ...h.env, EVENT_OBJECT: undefined };

  const memberOfficerOnly = await runEffect(noObjectsEnv, runEventCreate(noObjectsEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    verifiedMember: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }),
    input: dungeonInput(),
    key: "k-member-off-123",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(memberOfficerOnly.kind, "refused");
  assert.equal(memberOfficerOnly.decision.status, 403);
  assert.equal(memberOfficerOnly.decision.message, "Only a current officer can manage events.");
  assert.equal(h.counts.channelFetches, 0);

  const officerNoObjects = await runEffect(noObjectsEnv, runEventCreate(noObjectsEnv, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput(),
    key: "k-no-obj-1234567",
  }));

  assert.deepEqual(officerNoObjects, { kind: "unavailable_evidence", decision: { outcome: "unavailable_evidence", source: "website", reason: "binding", message: "Events are not available yet." } });

  const atNow = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput({ startsAt: NOW }),
    key: "k-at-now-1234567",
  }));

  assert.equal(atNow.kind, "refused");
  assert.equal(atNow.decision.status, 400);
  assert.equal(atNow.decision.message, "Choose a future start time.");
  assert.equal(h.counts.channelFetches, 0);

  const outsider = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OUTSIDER,
    input: dungeonInput(),
    key: "k-outsider-12345",
    source: "command",
    now: NOW,
    requireOfficer: false,
  }));

  assert.equal(outsider.kind, "refused");
  assert.equal(outsider.decision.status, 403);
  assert.equal(outsider.decision.reason, "not_allowed");

  h.state.membershipStatus = 503;

  const memberOutage = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    input: dungeonInput(),
    key: "k-outage-1234567",
    source: "command",
    now: NOW,
    requireOfficer: false,
  }));

  assert.equal(memberOutage.kind, "unavailable_evidence");
  assert.equal(memberOutage.decision.reason, "membership");
  h.state.membershipStatus = 200;

  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor({ memberId: MEMBER }),
    input: generalInput(),
    key: "k-mismatch-12345",
    source: "website",
    now: NOW,
    requireOfficer: false,
  })), /does not match memberId/u);

  const forbidden = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput({ channelId: PRIVATE_CHANNEL }),
    key: "k-forbidden-1234",
  }));

  assert.equal(forbidden.kind, "refused");
  assert.equal(forbidden.decision.status, 403);
  assert.equal(forbidden.decision.message, "You cannot use this event channel.");

  const wrongRaidChannel = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: raidInput({ channelId: LFG_CHANNEL }),
    key: "k-wrong-raid-123",
  }));

  assert.equal(wrongRaidChannel.kind, "refused");
  assert.equal(wrongRaidChannel.decision.status, 409);
  assert.equal(wrongRaidChannel.decision.message, "A single #official-raids channel with posting access is required.");

  const badRole = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput({ requiredRoleIds: ["999999999999999999"] }),
    key: "k-bad-role-12345",
  }));

  assert.equal(badRole.kind, "refused");
  assert.equal(badRole.decision.status, 400);

  const tempRole = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput({ attendeeRole: { mode: "existing", roleId: TEMP_PREFIX_ROLE } }),
    key: "k-temp-role-1234",
  }));

  assert.equal(tempRole.kind, "refused");
  assert.equal(tempRole.decision.status, 403);

  const channels = [{ id: EVENTS_CHANNEL, name: "events", canManageThreads: true }];

  h.state.rolesFail = true;

  const settingsOutage = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput({ requiredRoleIds: [ASSIGNABLE_ROLE] }),
    key: "k-role-outage-12",
  }));

  assert.equal(settingsOutage.kind, "unavailable_evidence");
  assert.equal(settingsOutage.decision.reason, "settings");
  h.state.rolesFail = false;

  h.state.channelsFail = true;

  const channelsOutage = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput(),
    key: "k-chan-outage-12",
  }));

  assert.equal(channelsOutage.kind, "unavailable_evidence");
  assert.equal(channelsOutage.decision.reason, "channels");
  h.state.channelsFail = false;

  h.hooks.onGetByName = () => { throw new Error("lookup boom"); };

  const lookupOutage = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput(),
    key: "k-lookup-fail-12",
  }));

  assert.equal(lookupOutage.kind, "unavailable_evidence");
  assert.equal(lookupOutage.decision.reason, "owner_lookup");
  assert.equal(h.counts.createCalls.length, 0);
  h.hooks.onGetByName = undefined;

  h.state.channelsFail = "lease";
  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), input: generalInput(), key: "k-lease-1", source: "chat", now: NOW, requireOfficer: true })), LeaseLost);
  h.state.channelsFail = false;

  h.state.rolesFail = "lease";
  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: generalInput({ requiredRoleIds: [ASSIGNABLE_ROLE] }), key: "k-lease-2", source: "chat", now: NOW, requireOfficer: true })), LeaseLost);
  h.state.rolesFail = false;

  h.hooks.onGetByName = () => { throw new LeaseLost("lease lost on getByName"); };

  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: generalInput(), key: "k-lease-3", source: "chat", now: NOW, requireOfficer: true })), LeaseLost);
  h.hooks.onGetByName = undefined;

  h.hooks.onCreate = () => { throw new LeaseLost("lease lost on create"); };

  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: generalInput(), key: "k-lease-4", source: "chat", now: NOW, requireOfficer: true })), LeaseLost);
  h.hooks.onCreate = undefined;

  const dstBad = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput({
      startsAt: "2027-03-07T08:30:00.000Z",
      endsAt: "2027-03-07T09:30:00.000Z",
      repeat: { frequency: "weekly", interval: 1, count: 2 },
    }),
    key: "k-dst-bad-123456",
  }));

  assert.equal(dstBad.kind, "refused");
  assert.equal(dstBad.decision.status, 400);
  assert.equal(h.stores.size, 0);
});

test("website, Activity, Discord, installer, and chat produce equivalent saved events and refusals", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());

  const webSession = await h.createWebSession(MEMBER);
  const activitySession = await h.createActivitySession(MEMBER);
  const addonKey = await h.installKey(MEMBER);

  const webRes = await runEffect(h.env, handleEventRequest(new Request("https://tiger.test/events/api/dungeons", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://tiger.test",
      Cookie: `tt_event_session=${webSession.token}`,
      "X-CSRF-Token": webSession.csrf,
      "Idempotency-Key": "web-dungeon-key-01",
    },
    body: JSON.stringify({ title: "Deadmines", description: "Equivalence", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(webRes?.status, 201);
  const webBody = Schema.decodeUnknownSync(eventBodySchema)(await webRes?.json());

  const actRes = await runPrepared(h.env, prepareActivityRequest(new Request("https://tiger.test/activity/events/api/dungeons", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${BOT}.discordsays.com`,
      Authorization: `Bearer ${activitySession.token}`,
      "X-CSRF-Token": activitySession.csrf,
      "Idempotency-Key": "act-dungeon-key-01",
    },
    body: JSON.stringify({ title: "Deadmines", description: "Equivalence", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(actRes?.status, 201);
  const actBody = Schema.decodeUnknownSync(eventBodySchema)(await actRes?.json());

  const openingId = snowflakeAt(NOW);
  const opened = Schema.decodeUnknownSync(interactionReplySchema)(await (await openDungeonForm(MEMBER, openingId, SECRET)).json());

  assert.ok(opened.data.custom_id !== undefined);

  const discordRes = await runPrepared(h.commandContext.env, prepareDungeonComponent({
    id: snowflakeAt("2026-11-02T18:01:00.000Z"),
    type: 5,
    actorId: MEMBER,
    token: "tok",
    channelId: LFG_CHANNEL,
    guildId: GUILD,
    customId: opened.data.custom_id,
    values: new Map([["dungeon", "Deadmines"], ["start", "2026-11-09T19:00"], ["notes", "Equivalence"]]),
    selectedValues: [],
    selected: new Map([["duration", ["120"]]]),
    messageId: null,
  }, h.commandContext));

  const discordText = Schema.decodeUnknownSync(interactionReplySchema)(await discordRes.json()).data.content ?? "";
  const discordId = /event=([a-f0-9]{16})/u.exec(discordText)?.[1];

  assert.ok(discordId !== undefined, `unexpected Discord reply: ${discordText}`);

  const addonRes = await runEffect(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${addonKey}`,
      "CF-Connecting-IP": "203.0.113.10",
    },
    body: JSON.stringify({
      command_id: "cmd-equiv-dungeon-1",
      op: "create",
      kind: "dungeon",
      title: "Deadmines",
      notes: "Equivalence",
      date: "2026-11-09",
      time: "19:00",
      time_zone: "America/Chicago",
      duration_minutes: 120,
    }),
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())));

  assert.equal(addonRes.status, 200);
  const addonBody = Schema.decodeUnknownSync(calendarReplySchema)(await addonRes.json());

  assert.equal(addonBody.outcome, "applied");

  const readsBeforeChat = h.counts.readCalls.length;
  const createTool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now: NOW, requestId: "req-equiv-1" }))).find(tool => tool.definition.function.name === "create_run");

  assert.ok(createTool !== undefined);

  const chatBody = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runPure(createTool.run(JSON.stringify({
    kind: "dungeon",
    title: "Deadmines",
    notes: "Equivalence",
    date: "2026-11-09",
    time: "19:00",
    timeZone: "America/Chicago",
    durationMinutes: 120,
  }), { id: "call-1" }))));

  assert.equal(chatBody.outcome, "created");
  assert.ok(chatBody.run !== undefined);
  assert.equal(h.counts.readCalls.length, readsBeforeChat, "createGuildRun must return saved event without rereading stub");

  const normalize = (id: string) => {
    const saved = h.stores.get(id)?.store.read();

    assert.ok(saved !== undefined && saved !== null, `missing saved event ${id}`);
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = saved;

    return rest;
  };

  const baseline = normalize(webBody.id);

  assert.deepEqual(normalize(actBody.id), baseline);
  assert.deepEqual(normalize(discordId), baseline);
  assert.deepEqual(normalize(addonBody.event_id), baseline);
  assert.deepEqual(normalize(chatBody.run.eventId), baseline);

  const webRaidRefused = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/raids", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-raid-refuse-01" },
    body: JSON.stringify({ title: "Karazhan", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago", size: 10 }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), csrfToken: "ok", surface: "website" }));

  assert.equal(webRaidRefused.status, 403);
  assert.equal(Schema.decodeUnknownSync(errorBodySchema)(await webRaidRefused.json()).error, "Only a current officer can manage raid events.");

  const chatRaidRefused = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runPure(createTool.run(JSON.stringify({
    kind: "raid",
    title: "Karazhan",
    date: "2026-11-09",
    time: "19:00",
    raidSize: 10,
    official: true,
  }), { id: "call-2" }))));

  assert.equal(chatRaidRefused.error, "Only a current officer can manage raid events. Nothing was created.");

  const addonRaidRefused = Schema.decodeUnknownSync(calendarReplySchema)(await (await runEffect(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.11" },
    body: JSON.stringify({ command_id: "cmd-equiv-raid-1", op: "create", kind: "raid", title: "Karazhan", date: "2026-11-09", time: "19:00", raid_size: 10 }),
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())))).json());

  assert.deepEqual([addonRaidRefused.outcome, addonRaidRefused.reason, addonRaidRefused.message], ["refused", "not_allowed", "Only a current officer can manage raid events."]);

  const memberUnofficial = await runEffect(h.env, createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), {
    kind: "raid",
    title: "PUG",
    date: "2026-11-09",
    time: "19:00",
    raid: { size: 10 },
  }, "member-pug-key", NOW, "chat"));

  assert.ok("event" in memberUnofficial);
  assert.equal(memberUnofficial.event.unofficial, true);
  assert.equal(memberUnofficial.event.organizerName, undefined);

  const officerRaidRes = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/raids", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-raid-allow-001" },
    body: JSON.stringify({ title: "Karazhan", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago", size: 10 }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(officerRaidRes.status, 201);
  assert.equal(Schema.decodeUnknownSync(eventBodySchema)(await officerRaidRes.json()).organizerName, "Officer One");

  const cmdRefused = Schema.decodeUnknownSync(interactionReplySchema)(await (await runEffect(h.commandContext.env, handleEventCommand({
    id: snowflakeAt("2026-11-02T18:02:00.000Z"),
    actorId: MEMBER,
    token: "tok",
    channelId: EVENTS_CHANNEL,
    guildId: GUILD,
    name: "event",
    path: ["event"],
    values: new Map([["title", "Party"], ["start", "2026-11-09T19:00"], ["end", "2026-11-09T21:00"], ["channel", EVENTS_CHANNEL]]),
    users: {},
  }, h.commandContext)))?.json());

  assert.equal(cmdRefused.data.content, "Only a current officer can manage events.");

  const cmdAllowed = Schema.decodeUnknownSync(interactionReplySchema)(await (await runEffect(h.commandContext.env, handleEventCommand({
    id: snowflakeAt("2026-11-02T18:03:00.000Z"),
    actorId: OFFICER,
    token: "tok",
    channelId: EVENTS_CHANNEL,
    guildId: GUILD,
    name: "event",
    path: ["event"],
    values: new Map([["title", "Party"], ["start", "2026-11-09T19:00"], ["end", "2026-11-09T21:00"], ["channel", EVENTS_CHANNEL]]),
    users: {},
  }, h.commandContext)))?.json());

  assert.match(cmdAllowed.data.content ?? "", /^Event created\. Discord delivery is queued\. https:\/\/tiger\.test\/events\?event=[a-f0-9]{16}$/u);

  const rawInitial = h.stores.get(Schema.decodeUnknownSync(eventBodySchema)(await (await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-event-opt-0001" },
    body: JSON.stringify(generalInput()),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }))).json()).id)?.database.prepare("SELECT initial_input FROM event_state WHERE id = 1").get();

  assert.equal(Schema.decodeUnknownSync(initialInputRowSchema)(rawInitial).initial_input.includes('"optional"'), false);

  const memberApiDungeon = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-member-evt-001" },
    body: JSON.stringify(dungeonInput()),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), csrfToken: "ok", surface: "website" }));

  assert.equal(memberApiDungeon.status, 403);
  assert.deepEqual(await memberApiDungeon.json(), { error: "Only a current officer can manage events." });

  h.state.channelsFail = true;

  const chan503 = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-chan-fail-0001" },
    body: JSON.stringify(generalInput()),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(chan503.status, 503);
  h.state.channelsFail = false;

  const { EVENT_OBJECT: _unusedObjects, ...envWithoutObjects } = h.env;

  assert.deepEqual(await runEffect(envWithoutObjects, createGuildRun(envWithoutObjects, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), {
    kind: "dungeon",
    title: "Deadmines",
    date: "2026-11-09",
    time: "19:00",
  }, "missing-obj-key", NOW)), { error: "Events are not available yet.", status: 503 });

  h.counts.channelFetches = 0;
  await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/dungeons", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-single-fetch-1" },
    body: JSON.stringify({ title: "Stockades", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), csrfToken: "ok", surface: "website" }));

  assert.equal(h.counts.channelFetches, 1);

  const noSecretRes = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "web-no-secret-0001" },
    body: JSON.stringify(generalInput()),
  }), { ...h.env, FORM_SECRET: "" }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(noSecretRes.status, 503);
  assert.deepEqual(await noSecretRes.json(), { error: "Events are not available here." });
});

test("repeating event partial commit distinguishes unknown, refused, lookup, and creator mismatch, and retry converges", async t => {
  const h = await openHarness();

  t.after(() => h.close());

  const channels = [{ id: EVENTS_CHANNEL, name: "events", canManageThreads: true }];
  const repeating = generalInput({ repeat: { frequency: "weekly", interval: 1, count: 3 } });
  const key = "repeat-partial-key-1";
  const id0 = await eventCreateOccurrenceId(OFFICER, key, 0);
  const id1 = await eventCreateOccurrenceId(OFFICER, key, 1);
  const id2 = await eventCreateOccurrenceId(OFFICER, key, 2);

  let failSecond = true;

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === id1 && failSecond) {
      failSecond = false;
      throw new Error("lost second reply");
    }

    return commit();
  };

  const firstAttempt = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: repeating,
    key,
  }));

  assert.equal(firstAttempt.kind, "partial_commit");
  assert.deepEqual(firstAttempt.decision, {
    outcome: "partial_commit",
    source: "website",
    firstEventId: id0,
    committedEventIds: [id0],
    totalCount: 3,
    failedIndex: 1,
    failedEventId: id1,
    failureKind: "unknown_commit",
    message: "Only part of the repeating event was confirmed. Retry with the same request key.",
  });
  assert.deepEqual(h.counts.createCalls, [id0, id1]);
  assert.equal(h.stores.size, 1);

  h.hooks.onCreate = undefined;

  const retried = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: repeating,
    key,
  }));

  assert.equal(retried.kind, "applied");
  assert.deepEqual(retried.decision.eventIds, [id0, id1, id2]);
  assert.equal(h.stores.size, 3);

  const conflictKey = "repeat-conflict-key";
  const cid0 = await eventCreateOccurrenceId(OFFICER, conflictKey, 0);
  const cid1 = await eventCreateOccurrenceId(OFFICER, conflictKey, 1);
  const pair = generalInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } });

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => (
    id === cid1 ? { error: "This request key was already used for another event.", status: 409 } : commit()
  );

  const conflictRes = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": conflictKey },
    body: JSON.stringify(pair),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor(), csrfToken: "ok", surface: "website" }));

  assert.equal(conflictRes.status, 409);
  assert.deepEqual(await conflictRes.json(), { error: "This request key was already used for another event." });

  const conflictOutcome = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: pair,
    key: conflictKey,
  }));

  assert.equal(conflictOutcome.kind, "partial_commit");
  assert.equal(conflictOutcome.decision.failureKind, "refused");
  assert.equal(conflictOutcome.decision.refusalStatus, 409);
  assert.equal(conflictOutcome.decision.refusalReason, "key_conflict");
  assert.deepEqual(conflictOutcome.decision.committedEventIds, [cid0]);

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => {
    const res = commit();

    return id === cid1 && "event" in res ? { event: { ...res.event, creatorId: OTHER_MEMBER } } : res;
  };

  const foreignSecond = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: pair,
    key: conflictKey,
  }));

  assert.equal(foreignSecond.kind, "partial_commit");
  assert.equal(foreignSecond.decision.refusalStatus, 409);
  assert.equal(foreignSecond.decision.refusalReason, "key_conflict");
  assert.equal(foreignSecond.decision.message, "This request key was already used. Reload the form.");

  h.hooks.onCreate = undefined;
  h.hooks.onGetByName = name => {
    if (name === cid1) throw new Error("second stub down");
  };

  const lookupSecond = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: pair,
    key: conflictKey,
  }));

  assert.equal(lookupSecond.kind, "partial_commit");
  assert.equal(lookupSecond.decision.failureKind, "unavailable_evidence");
  h.hooks.onGetByName = undefined;

  h.hooks.onCreate = () => ({ error: "This run was deleted or is being deleted. Use a new request key.", status: 410 });

  const deleted = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput(),
    key: "single-deleted-key",
  }));

  assert.equal(deleted.kind, "refused");
  assert.equal(deleted.decision.status, 410);
  assert.equal(deleted.decision.reason, "gone");

  h.hooks.onCreate = undefined;
  const reuseKey = "single-reuse-key-1";

  assert.equal((await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: generalInput({ title: "First" }), key: reuseKey, source: "website", now: NOW, requireOfficer: true }))).kind, "applied");

  const conflictSingle = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { memberId: OFFICER, verifiedMember: makeActor(), channels, input: generalInput({ title: "Second" }), key: reuseKey, source: "website", now: NOW, requireOfficer: true }));

  assert.equal(conflictSingle.kind, "refused");
  assert.equal(conflictSingle.decision.status, 409);
  assert.equal(conflictSingle.decision.reason, "key_conflict");
});

test("unknown commit and weekly lost reply or partial commit recover cleanly across HTTP, chat, and installer", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());

  const channels = [
    { id: LFG_CHANNEL, name: "lfg", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
  ];

  let dropOnce = true;

  h.hooks.onCreate = (_id, _input, _creatorId, _now, _seriesId, commit) => {
    const saved = commit();

    if (dropOnce) {
      dropOnce = false;
      throw new Error("rpc reply dropped after commit");
    }

    return saved;
  };

  const lostHttp = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/dungeons", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "lost-single-http-1" },
    body: JSON.stringify({ title: "Wailing Caverns", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), csrfToken: "ok", surface: "website" }));

  assert.equal(lostHttp.status, 503);
  assert.deepEqual(await lostHttp.json(), { error: "The event creation could not be confirmed." });

  const recoveredHttp = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/dungeons", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "lost-single-http-1" },
    body: JSON.stringify({ title: "Wailing Caverns", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }), csrfToken: "ok", surface: "website" }));

  assert.equal(recoveredHttp.status, 201);
  assert.equal(h.stores.size, 1);

  const chatTool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: MEMBER, now: NOW, requestId: "req-lost-1" }))).find(tool => tool.definition.function.name === "create_run");

  assert.ok(chatTool !== undefined);
  const chatArgs = JSON.stringify({ kind: "dungeon", title: "Shadowfang", date: "2026-11-09", time: "19:00" });

  dropOnce = true;
  await assert.rejects(runPure(chatTool.run(chatArgs, { id: "c1" })), /rpc reply dropped after commit/u);
  const chatRecovered = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runPure(chatTool.run(chatArgs, { id: "c2" }))));

  assert.equal(chatRecovered.outcome, "created");
  assert.equal(h.stores.size, 2);

  const addonKey = await h.installKey(MEMBER);
  const addonPayload = JSON.stringify({ command_id: "cmd-lost-1", op: "create", kind: "dungeon", title: "Blackfathom", date: "2026-11-09", time: "19:00" });

  dropOnce = true;

  const addonLost = await runEffect(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.20" },
    body: addonPayload,
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())));

  assert.equal(addonLost.status, 503);

  const addonRecovered = Schema.decodeUnknownSync(calendarReplySchema)(await (await runEffect(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.21" },
    body: addonPayload,
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())))).json());

  assert.deepEqual([addonRecovered.outcome, addonRecovered.result], ["applied", "created"]);
  assert.equal(h.stores.size, 3);
  h.hooks.onCreate = undefined;

  const weeklyKey = "weekly-lost-read-1";
  const seriesId = await eventCreateSeriesId(OFFICER, weeklyKey);
  const week0Id = await eventCreateSeriesOccurrenceId(seriesId, 0);
  let failRead = true;

  h.hooks.onRead = (id, read) => {
    if (id === week0Id && failRead) {
      failRead = false;
      throw new Error("final read dropped");
    }

    return read();
  };

  const retryWeekly = () => runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: weeklyKey,
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: null },
  }));

  const weeklyLost = await retryWeekly();

  assert.equal(weeklyLost.kind, "lost_reply");
  assert.deepEqual(weeklyLost.decision, {
    outcome: "lost_reply",
    source: "website",
    mode: "weekly",
    eventId: week0Id,
    seriesId,
    message: "The weekly raid was saved, but its confirmation reply was lost. Retry with the same request key.",
  });

  failRead = true;
  assert.equal((await retryWeekly()).kind, "lost_reply");

  h.hooks.onRead = undefined;
  const weeklyRecovered = await retryWeekly();

  assert.equal(weeklyRecovered.kind, "applied");
  assert.equal(weeklyRecovered.decision.eventId, week0Id);
  assert.equal(weeklyRecovered.decision.seriesId, seriesId);

  const unknownWeeklyKey = "weekly-unknown-001";
  const unknownSeriesId = await eventCreateSeriesId(OFFICER, unknownWeeklyKey);
  const unknownWeek0 = await eventCreateSeriesOccurrenceId(unknownSeriesId, 0);

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === unknownWeek0) throw new Error("week 0 down");

    return commit();
  };

  const weeklyUnknown = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput(),
    key: unknownWeeklyKey,
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(weeklyUnknown.kind, "unknown_commit");
  assert.equal(weeklyUnknown.decision.mode, "weekly");
  assert.equal(weeklyUnknown.decision.seriesId, unknownSeriesId);

  const partialWeeklyKey = "weekly-partial-001";
  const partialSeriesId = await eventCreateSeriesId(OFFICER, partialWeeklyKey);
  const partialWeek0 = await eventCreateSeriesOccurrenceId(partialSeriesId, 0);
  const partialWeek1 = await eventCreateSeriesOccurrenceId(partialSeriesId, 1);

  let failWeek1 = true;

  h.hooks.onCreate = (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === partialWeek1 && failWeek1) {
      failWeek1 = false;
      throw new Error("week 1 down");
    }

    return commit();
  };

  const springNow = "2027-03-08T00:30:00.000Z";
  const springRaid = raidInput({ startsAt: "2027-03-08T01:00:00.000Z", endsAt: "2027-03-08T04:00:00.000Z" });

  const weeklyPartial = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: springRaid,
    key: partialWeeklyKey,
    source: "website",
    now: springNow,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(weeklyPartial.kind, "partial_commit");
  assert.deepEqual(weeklyPartial.decision.committedEventIds, [partialWeek0]);
  assert.equal(weeklyPartial.decision.failedIndex, 1);
  assert.equal(weeklyPartial.decision.failedEventId, partialWeek1);
  assert.equal(weeklyPartial.decision.failureKind, "unknown_commit");

  h.hooks.onCreate = undefined;

  const weeklyPartialRetry = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: springRaid,
    key: partialWeeklyKey,
    source: "website",
    now: springNow,
    requireOfficer: false,
    weekly: { until: null },
  }));

  assert.equal(weeklyPartialRetry.kind, "applied");
  assert.equal(weeklyPartialRetry.decision.eventId, partialWeek0);
  assert.ok(h.stores.get(partialWeek0)?.store.read() !== null);
  assert.ok(h.stores.get(partialWeek1)?.store.read() !== null);
});

for (const weekly of [false, true]) {
  test(`creation retry with weekly=${weekly} withholds an event moved to another channel`, async t => {
    const h = await openHarness();

    t.after(() => h.close());

    const create = () => runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER,
      verifiedMember: makeActor(),
      channels: [{ id: RAID_CHANNEL, name: "official-raids", canManageThreads: true }],
      input: raidInput(),
      key: "move-before-retry",
      source: "website",
      now: NOW,
      requireOfficer: false,
      weekly: weekly ? { until: null } : undefined,
    }));

    assert.equal((await create()).kind, "applied");
    h.hooks.onRead = (_id, read) => {
      const saved = read();

      return saved === null ? null : { ...saved, channelId: LFG_CHANNEL };
    };

    h.hooks.onCreate = (_id, _input, _creator, _now, _series, commit) => {
      const saved = commit();

      return "event" in saved ? { event: { ...saved.event, channelId: LFG_CHANNEL } } : saved;
    };

    const retry = await create();

    assert.equal(retry.kind, "refused");
    assert.equal("event" in retry, false);
  });
}

test("runEventCreate and surfaces execute the real eventCreate handler and shared run without evaluateEventCreate", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());

  const channels = [
    { id: EVENTS_CHANNEL, name: "events", canManageThreads: true },
    { id: LFG_CHANNEL, name: "lfg", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
  ];

  const actor = makeActor({ displayName: "Officer Exact", roles: [OFFICER_ROLE, ASSIGNABLE_ROLE], canManageRosters: true, isOwner: true });
  const readsBefore = h.counts.readCalls.length;

  const directId = await eventCreateOccurrenceId(OFFICER, "pin-direct-run-01", 0);
  const directEvent: GuildEvent = { ...generalInput({ title: "Private Title" }), id: directId, creatorId: OFFICER, createdAt: NOW, updatedAt: NOW, version: 1, attendees: [] };

  const directResult = await run(eventCreate, {
    key: "pin-direct-run-01",
    kind: "general",
    unofficial: false,
    optional: false,
    startsAt: FUTURE_START,
    channelId: EVENTS_CHANNEL,
    weekly: null,
  }, makeServices(() => Effect.succeed({
    actor,
    requireOwner: () => Effect.succeed({
      prepareOccurrences: () => Effect.succeed([{ commit: () => Effect.succeed({ event: directEvent }) }]),
      startSeries: () => Effect.die(new Error("unused")),
    }),
    loadChannels: () => Effect.succeed([{ id: EVENTS_CHANNEL, name: "events" }]),
    checkSettings: () => Effect.void,
  })));

  assert.ok(Result.isSuccess(directResult));
  assert.deepEqual(Object.keys(directResult.success).sort(), ["eventId", "eventIds", "kind", "outcome", "source", "status", "version"]);
  assert.equal("actor" in directResult.success, false);
  assert.equal("event" in directResult.success, false);

  const single = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput({ title: "Exact Single", description: "Full snapshot body" }),
    key: "pin-handler-single-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(single.kind, "applied");
  assert.equal(single.actor, actor);
  assert.equal(single.event.title, "Exact Single");
  assert.equal(single.event.description, "Full snapshot body");
  assert.deepEqual(single.event.attendees, []);
  assert.equal(single.event.id, single.decision.eventId);
  assert.deepEqual(Object.keys(single.decision).sort(), ["eventId", "eventIds", "kind", "outcome", "source", "status", "version"]);
  assert.equal(h.counts.readCalls.length, readsBefore);

  const repeat = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput({ title: "Exact Repeat", repeat: { frequency: "weekly", interval: 1, count: 2 } }),
    key: "pin-handler-repeat-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(repeat.kind, "applied");
  assert.equal(repeat.decision.eventIds.length, 2);
  assert.equal(repeat.event.id, repeat.decision.eventIds[0]);
  assert.equal(repeat.event.id, repeat.decision.eventId);
  assert.equal(repeat.event.startsAt, FUTURE_START);
  assert.equal(h.counts.readCalls.length, readsBefore);

  const weekly = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: raidInput({ title: "Exact Weekly" }),
    key: "pin-handler-weekly-1",
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: "2026-12-01" },
  }));

  assert.equal(weekly.kind, "applied");
  assert.equal(weekly.actor, actor);
  assert.equal(weekly.event.title, "Exact Weekly");
  assert.equal(weekly.event.id, weekly.decision.eventId);
  assert.equal(weekly.event.seriesId, weekly.decision.seriesId);
  assert.deepEqual(Object.keys(weekly.decision).sort(), ["eventId", "eventIds", "kind", "outcome", "seriesId", "source", "status", "version"]);

  const refused = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: MEMBER,
    verifiedMember: makeActor({ memberId: MEMBER, canManage: false, roles: [MEMBER_ROLE] }),
    channels,
    input: dungeonInput(),
    key: "pin-handler-refused-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(refused.kind, "refused");
  assert.equal("actor" in refused, false);
  assert.equal("event" in refused, false);
  assert.equal("cause" in refused, false);

  const illegal = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: { ...dungeonInput(), unofficial: true },
    key: "pin-handler-illegal-1",
    source: "website",
    now: NOW,
    requireOfficer: false,
  }));

  assert.equal(illegal.kind, "refused");
  assert.equal(illegal.decision.status, 400);

  const noSecret = await runEffect(h.env, runEventCreate({ ...h.env, FORM_SECRET: "" }, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput(),
    key: "pin-handler-secret-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(noSecret.kind, "unavailable_evidence");
  assert.equal("cause" in noSecret, false);

  const channelError = new Error("exact-channel-fault");

  const failingChannelTransport: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/channels")) throw channelError;

    return h.transport(input, init);
  };

  const channelFault = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(failingChannelTransport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    input: generalInput(),
    key: "pin-handler-chan-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(channelFault.kind, "unavailable_evidence");
  assert.ok(channelFault.cause instanceof Error);
  assert.equal(channelFault.cause, channelError);
  assert.equal("cause" in channelFault.decision, false);

  const commitError = new Error("exact-commit-fault");

  h.hooks.onCreate = () => { throw commitError; };

  const commitFault = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput(),
    key: "pin-handler-commit-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  h.hooks.onCreate = undefined;
  assert.equal(commitFault.kind, "unknown_commit");
  assert.ok(commitFault.cause !== undefined && !(commitFault.cause instanceof Error) && commitFault.cause.kind === "owner");
  assert.equal(commitFault.cause.cause, commitError);
  assert.equal("cause" in commitFault.decision, false);

  const leaseError = new LeaseLost("exact-lease-fault");

  h.hooks.onCreate = () => { throw leaseError; };

  await assert.rejects(runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput(),
    key: "pin-handler-lease-1",
    source: "chat",
    now: NOW,
    requireOfficer: true,
  })), error => error === leaseError);
  h.hooks.onCreate = undefined;

  const lookupError = new Error("exact-lookup-fault");

  h.hooks.onGetByName = () => { throw lookupError; };

  const lookupFault = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput(),
    key: "pin-handler-lookup-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  h.hooks.onGetByName = undefined;
  assert.equal(lookupFault.kind, "unavailable_evidence");
  assert.ok(lookupFault.cause !== undefined && !(lookupFault.cause instanceof Error) && lookupFault.cause.kind === "owner");
  assert.equal(lookupFault.cause.cause, lookupError);
  assert.equal("cause" in lookupFault.decision, false);

  const weeklyError = new Error("exact-weekly-fault");

  h.hooks.onCreate = () => { throw weeklyError; };

  const weeklyFault = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: raidInput(),
    key: "pin-handler-wfault-1",
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: null },
  }));

  h.hooks.onCreate = undefined;
  assert.equal(weeklyFault.kind, "unknown_commit");
  assert.ok(weeklyFault.cause !== undefined && !(weeklyFault.cause instanceof Error) && weeklyFault.cause.kind === "store");
  assert.ok(weeklyFault.cause.error instanceof D1Failed);
  assert.equal(weeklyFault.cause.error.operation, "event-series.createOccurrence");
  assert.equal(weeklyFault.cause.error.cause, weeklyError);
  assert.equal("cause" in weeklyFault.decision, false);

  const fetchesBeforeInvalid = h.counts.channelFetches;
  const createsBeforeInvalid = h.counts.createCalls.length;

  const malformedCases = [
    { key: "", input: generalInput(), weekly: undefined },
    { key: "   ", input: generalInput(), weekly: undefined },
    { key: "pin-bad-channel", input: { ...generalInput(), channelId: "123" }, weekly: undefined },
    { key: "pin-bad-start", input: { ...generalInput(), startsAt: "not-a-date" }, weekly: undefined },
    { key: "pin-bad-until", input: raidInput(), weekly: { until: "2026/12/01" } },
  ];

  for (const item of malformedCases) {
    const invalid = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
      memberId: OFFICER,
      verifiedMember: actor,
      input: item.input,
      key: item.key,
      source: "website",
      now: NOW,
      requireOfficer: true,
      weekly: item.weekly,
    }));

    assert.equal(invalid.kind, "invalid");
    assert.ok(invalid.error instanceof InvalidInput);
  }

  assert.equal(h.counts.channelFetches, fetchesBeforeInvalid);
  assert.equal(h.counts.createCalls.length, createsBeforeInvalid);

  const memberActor = makeActor({ memberId: MEMBER, displayName: "Member One", canManage: false, roles: [MEMBER_ROLE] });
  const webSession = await h.createWebSession(MEMBER);
  const actSession = await h.createActivitySession(MEMBER);
  const addonKey = await h.installKey(MEMBER);

  const badWeb = await runEffect(h.env, handleEventApi(new Request("https://tiger.test/events/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "   " },
    body: JSON.stringify(generalInput()),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), NOW, { actor, csrfToken: "ok", surface: "website" }));

  assert.equal(badWeb.status, 400);

  const webOk = await runEffect(h.env, handleEventRequest(new Request("https://tiger.test/events/api/dungeons", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://tiger.test",
      Cookie: `tt_event_session=${webSession.token}`,
      "X-CSRF-Token": webSession.csrf,
      "Idempotency-Key": "pin-surf-web-001",
    },
    body: JSON.stringify({ title: "Surface Web", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(webOk?.status, 201);

  const actOk = await runPrepared(h.env, prepareActivityRequest(new Request("https://tiger.test/activity/events/api/dungeons", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: `https://${BOT}.discordsays.com`,
      Authorization: `Bearer ${actSession.token}`,
      "X-CSRF-Token": actSession.csrf,
      "Idempotency-Key": "pin-surf-act-001",
    },
    body: JSON.stringify({ title: "Surface Act", startsAt: FUTURE_START, endsAt: FUTURE_END, timeZone: "America/Chicago" }),
  }), h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), () => new Date(NOW)));

  assert.equal(actOk?.status, 201);

  const cmdRes = await runEffect(h.commandContext.env, handleEventCommand({
    id: snowflakeAt("2026-11-02T18:10:00.000Z"),
    actorId: OFFICER,
    token: "tok",
    channelId: EVENTS_CHANNEL,
    guildId: GUILD,
    name: "event",
    path: ["event"],
    values: new Map([["title", "Surface Cmd"], ["start", "2026-11-09T19:00"], ["end", "2026-11-09T21:00"], ["channel", EVENTS_CHANNEL]]),
    users: {},
  }, h.commandContext));

  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await cmdRes?.json()).data.content ?? "", /^Event created\./u);

  const opened = Schema.decodeUnknownSync(interactionReplySchema)(await (await openDungeonForm(MEMBER, snowflakeAt(NOW), SECRET)).json());
  const customId = opened.data.custom_id ?? assert.fail("missing modal custom_id");

  const modalRes = await runPrepared(h.commandContext.env, prepareDungeonComponent({
    id: snowflakeAt("2026-11-02T18:00:30.000Z"),
    type: 5,
    actorId: MEMBER,
    token: "tok",
    channelId: LFG_CHANNEL,
    guildId: GUILD,
    customId,
    values: new Map([["dungeon", "Surface Modal"], ["start", "2026-11-09T19:00"], ["notes", ""]]),
    selectedValues: [],
    selected: new Map([["duration", ["120"]]]),
    messageId: null,
  }, h.commandContext));

  assert.match(Schema.decodeUnknownSync(interactionReplySchema)(await modalRes.json()).data.content ?? "", /^Run created\./u);

  const addonOk = await runEffect(h.env, handleCalendarRequest(new Request("https://tiger.test/api/addon/calendar/action", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${addonKey}`, "CF-Connecting-IP": "203.0.113.55" },
    body: JSON.stringify({ command_id: "pin-surf-addon-1", op: "create", kind: "dungeon", title: "Surface Addon", date: "2026-11-09", time: "19:00" }),
  }), h.env, NOW, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit())));

  assert.equal(addonOk.status, 200);

  const createTool = (effectTools(h.env, eventTools(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), { requester: memberActor.memberId, now: NOW, requestId: "pin-surf-chat-1" }))).find(tool => tool.definition.function.name === "create_run");

  assert.ok(createTool !== undefined);
  const chatOk = Schema.decodeUnknownSync(chatReplySchema)(JSON.parse(await runPure(createTool.run(JSON.stringify({ kind: "dungeon", title: "Surface Chat", date: "2026-11-09", time: "19:00" }), { id: "c-pin" }))));

  assert.equal(chatOk.outcome, "created");
});

test("concurrent runEventCreate calls isolate actors, first event snapshots, and raw failure causes", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());

  const handler = t.mock.method(eventCreate, "handler");

  const channels = [
    { id: EVENTS_CHANNEL, name: "events", canManageThreads: true },
    { id: LFG_CHANNEL, name: "lfg", canManageThreads: true },
    { id: RAID_CHANNEL, name: "official-raids", canManageThreads: true },
  ];

  const keyAlpha = "conc-alpha-key-01";
  const keyBeta = "conc-beta-key-001";
  const keyCommit = "conc-commit-key-1";
  const keyWeeklyLost = "conc-wlost-key-01";
  const keyPartialRefused = "conc-pref-key-001";
  const keyPartialFault = "conc-pfault-key-1";

  const alphaId0 = await eventCreateOccurrenceId(OFFICER, keyAlpha, 0);
  const alphaId1 = await eventCreateOccurrenceId(OFFICER, keyAlpha, 1);
  const betaId0 = await eventCreateOccurrenceId(OTHER_MEMBER, keyBeta, 0);
  const commitId0 = await eventCreateOccurrenceId(OFFICER, keyCommit, 0);
  const weeklySeriesId = await eventCreateSeriesId(OFFICER, keyWeeklyLost);
  const weeklyWeek0 = await eventCreateSeriesOccurrenceId(weeklySeriesId, 0);
  const partialRefId1 = await eventCreateOccurrenceId(OFFICER, keyPartialRefused, 1);
  const partialFaultId1 = await eventCreateOccurrenceId(OFFICER, keyPartialFault, 1);

  const alphaMidway = deferred();
  const releaseAlpha = deferred();
  const officerActorStarted = deferred();
  const releaseOfficerActor = deferred();

  const errChannels = new Error("concurrent-channels-error");
  const errSettings = new Error("concurrent-settings-error");
  const errCommit = new Error("concurrent-commit-error");
  const errReplyLost = new Error("concurrent-reply-lost-error");
  const errPartial = new Error("concurrent-partial-error");

  const baseTransport = h.transport;

  const customTransport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path.endsWith(`/members/${OFFICER}`)) {
      officerActorStarted.resolve();
      await releaseOfficerActor.promise;
    }

    if (path.endsWith(`/members/${OTHER_MEMBER}`)) {
      return Response.json({ user: { id: OTHER_MEMBER, username: "Member Two" }, roles: [OFFICER_ROLE] });
    }

    return baseTransport(input, init);
  };

  const failingChannelTransport: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/channels")) throw errChannels;

    return baseTransport(input, init);
  };

  const failingSettingsTransport: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/roles")) throw errSettings;

    return baseTransport(input, init);
  };

  h.hooks.onCreate = async (id, _input, _creatorId, _now, _seriesId, commit) => {
    if (id === alphaId1) {
      alphaMidway.resolve();
      await releaseAlpha.promise;
    }

    if (id === commitId0) throw errCommit;

    if (id === partialRefId1) return { error: "This request key was already used for another event.", status: 409 };

    if (id === partialFaultId1) throw errPartial;

    return commit();
  };

  h.hooks.onRead = (id, read) => {
    if (id === weeklyWeek0) throw errReplyLost;

    return read();
  };

  const actorOther = makeActor({ memberId: OTHER_MEMBER, displayName: "Officer Beta", roles: [OFFICER_ROLE], canManageRosters: false });

  const alphaPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(customTransport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    channels,
    input: generalInput({ title: "Alpha First", repeat: { frequency: "weekly", interval: 1, count: 2 } }),
    key: keyAlpha,
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  await officerActorStarted.promise;

  const betaPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(customTransport, createDiscordGlobalLimit()), {
    memberId: OTHER_MEMBER,
    verifiedMember: actorOther,
    channels,
    input: generalInput({ title: "Beta Single" }),
    key: keyBeta,
    source: "activity",
    now: NOW,
    requireOfficer: true,
  }));

  const channelFailPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(failingChannelTransport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    input: generalInput(),
    key: "conc-chan-key-001",
  }));

  const settingsFailPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(failingSettingsTransport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput({ requiredRoleIds: [ASSIGNABLE_ROLE] }),
    key: "conc-set-key-0001",
  }));

  const commitFailPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(baseTransport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: generalInput(),
    key: keyCommit,
    source: "chat",
    now: NOW,
    requireOfficer: true,
  }));

  const weeklyLostPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(baseTransport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: makeActor(),
    channels,
    input: raidInput({ title: "Weekly Lost" }),
    key: keyWeeklyLost,
    source: "website",
    now: NOW,
    requireOfficer: false,
    weekly: { until: null },
  }));

  const partialRefPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(baseTransport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }),
    key: keyPartialRefused,
  }));

  const partialFaultPromise = runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(baseTransport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput({ repeat: { frequency: "weekly", interval: 1, count: 2 } }),
    key: keyPartialFault,
  }));

  const noCauseBindingPromise = runEffect(h.env, runEventCreate({ ...h.env, FORM_SECRET: "" }, withDiscordGlobalLimit(baseTransport, createDiscordGlobalLimit()), {
    ...officerWebsiteRequest(NOW),
    channels,
    input: generalInput(),
    key: "conc-bind-key-001",
  }));

  const [beta, channelFail, settingsFail, commitFail, weeklyLost, partialRef, partialFault, noCauseBinding] = await Promise.all([
    betaPromise,
    channelFailPromise,
    settingsFailPromise,
    commitFailPromise,
    weeklyLostPromise,
    partialRefPromise,
    partialFaultPromise,
    noCauseBindingPromise,
  ]);

  releaseOfficerActor.resolve();
  await alphaMidway.promise;
  releaseAlpha.resolve();
  const alpha = await alphaPromise;

  assert.equal(handler.mock.callCount(), 9);

  assert.equal(alpha.kind, "applied");
  assert.equal(alpha.actor.memberId, OFFICER);
  assert.equal(alpha.actor.displayName, "Officer One");
  assert.equal(alpha.event.id, alphaId0);
  assert.equal(alpha.event.title, "Alpha First");
  assert.deepEqual(alpha.decision.eventIds, [alphaId0, alphaId1]);

  assert.equal(beta.kind, "applied");
  assert.equal(beta.actor, actorOther);
  assert.equal(beta.event.id, betaId0);
  assert.equal(beta.event.title, "Beta Single");

  assert.equal(channelFail.kind, "unavailable_evidence");
  assert.ok(channelFail.cause instanceof Error);
  assert.equal(channelFail.cause, errChannels);
  assert.equal("cause" in channelFail.decision, false);

  assert.equal(settingsFail.kind, "unavailable_evidence");
  assert.ok(settingsFail.cause instanceof Error);
  assert.equal(settingsFail.cause, errSettings);
  assert.equal("cause" in settingsFail.decision, false);

  assert.equal(commitFail.kind, "unknown_commit");
  assert.ok(commitFail.cause !== undefined && !(commitFail.cause instanceof Error) && commitFail.cause.kind === "owner");
  assert.equal(commitFail.cause.cause, errCommit);
  assert.equal("cause" in commitFail.decision, false);

  assert.equal(weeklyLost.kind, "lost_reply");
  assert.ok(weeklyLost.cause !== undefined && !(weeklyLost.cause instanceof Error) && weeklyLost.cause.kind === "store");
  assert.ok(weeklyLost.cause.error instanceof D1Failed);
  assert.equal(weeklyLost.cause.error.operation, "event-series.readFirst");
  assert.equal(weeklyLost.cause.error.cause, errReplyLost);
  assert.equal("cause" in weeklyLost.decision, false);

  assert.equal(partialRef.kind, "partial_commit");
  assert.equal(partialRef.decision.failureKind, "refused");
  assert.equal("cause" in partialRef, false);

  assert.equal(partialFault.kind, "partial_commit");
  assert.ok(partialFault.cause !== undefined && !(partialFault.cause instanceof Error) && partialFault.cause.kind === "owner");
  assert.equal(partialFault.cause.cause, errPartial);
  assert.equal("cause" in partialFault.decision, false);

  assert.equal(noCauseBinding.kind, "unavailable_evidence");
  assert.equal("cause" in noCauseBinding, false);
});

test("loadEventCreateChannels fails with a typed D1Failed that carries LeaseLost", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());
  h.state.channelsFail = "lease";

  const failed = await runPure(Effect.flip(loadEventCreateChannels(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), makeActor(), "manage", "chat")));

  assert.ok(failed instanceof D1Failed);
  assert.equal(failed.operation, "events-create-action.loadChannels");
  assert.ok(failed.cause instanceof LeaseLost);
});

test("typed event create and store failure boundaries preserve non-Error rejections, D1Failed operations, and interrupts", async t => {
  const h = await openHarness({ optionalRaidsChannelId: OPTIONAL_CHANNEL });

  t.after(() => h.close());
  const actor = makeActor();
  const channels = [{ id: EVENTS_CHANNEL, name: "events" }];
  const nonErrorRejection = { code: "E_NON_ERROR", detail: "owner-string-or-object" };

  h.hooks.onCreate = () => Promise.reject(nonErrorRejection);

  const nonErrorOutcome = await runEffect(h.env, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: generalInput(),
    key: "typed-non-error-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(nonErrorOutcome.kind, "unknown_commit");
  assert.ok(nonErrorOutcome.cause !== undefined && !(nonErrorOutcome.cause instanceof Error) && nonErrorOutcome.cause.kind === "owner");
  assert.equal(nonErrorOutcome.cause.cause, nonErrorRejection);

  const nonErrorGuildResult = await runEffect(h.env, Effect.result(createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), actor, {
    kind: "event",
    title: "Non-error Guild Run",
    date: "2026-11-09",
    time: "19:00",
  }, "typed-non-error-guild-1", NOW, "chat")));

  assert.ok(Result.isFailure(nonErrorGuildResult));
  assert.ok(nonErrorGuildResult.failure instanceof D1Failed);
  assert.equal(nonErrorGuildResult.failure.operation, "events.createGuildRun");
  assert.equal(nonErrorGuildResult.failure.cause, nonErrorRejection);

  const weeklyRootCause = new Error("series-op-preserved");

  h.hooks.onCreate = () => Promise.reject(weeklyRootCause);

  const weeklyGuildResult = await runEffect(h.env, Effect.result(createGuildRun(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), actor, {
    kind: "raid",
    title: "Weekly Op Retention",
    date: "2026-11-09",
    time: "19:00",
    raid: { size: 10, optional: true, repeat: { until: null } },
  }, "typed-weekly-op-1", NOW, "chat")));

  h.hooks.onCreate = undefined;
  assert.ok(Result.isFailure(weeklyGuildResult), JSON.stringify(weeklyGuildResult));
  assert.ok(weeklyGuildResult.failure instanceof D1Failed);
  assert.equal(weeklyGuildResult.failure.operation, "event-series.createOccurrence");
  assert.equal(weeklyGuildResult.failure.cause, weeklyRootCause);

  let interruptHandlerCalled = false;

  const interruptExit = await runPure(Effect.exit(handleEventStoreCause(Cause.interrupt(0), () => {
    interruptHandlerCalled = true;

    return Effect.succeed("unexpected");
  })));

  assert.equal(interruptHandlerCalled, false);
  assert.ok(Exit.isFailure(interruptExit));
  assert.equal(Cause.hasInterruptsOnly(interruptExit.cause), true);

  const leaseError = new LeaseLost("store-cause-lease");

  const leaseStoreExit = await runPure(Effect.exit(handleEventStoreCause(
    Cause.fail(new D1Failed({ operation: "test.lease", cause: leaseError })),
    () => Effect.succeed("unexpected"),
  )));

  assert.ok(Exit.isFailure(leaseStoreExit));
  assert.equal(Cause.squash(leaseStoreExit.cause), leaseError);

  const defectPayload = "raw-defect-token";

  const defectResult = await runPure(handleEventStoreCause(
    Cause.die(defectPayload),
    failure => Effect.succeed(failure),
  ));

  assert.equal(defectResult.kind, "defect");
  assert.equal(defectResult.cause, defectPayload);

  const repeatInsertBoom = new Error("repeat-insert-fault");

  const repeatInsertEnv = {
    ...h.env,
    DB: {
      ...h.env.DB,
      prepare: (query: string) => {
        if (query.includes("INSERT OR IGNORE INTO event_repeat_creates")) throw repeatInsertBoom;

        return h.env.DB.prepare(query);
      },
    },
  };

  const repeatInsertOutcome = await runEffect(repeatInsertEnv, runEventCreate(h.env, withDiscordGlobalLimit(h.transport, createDiscordGlobalLimit()), {
    memberId: OFFICER,
    verifiedMember: actor,
    channels,
    input: { ...generalInput(), repeat: { frequency: "weekly", interval: 1, count: 2 } },
    key: "typed-repeat-insert-1",
    source: "website",
    now: NOW,
    requireOfficer: true,
  }));

  assert.equal(repeatInsertOutcome.kind, "unavailable_evidence");
  assert.ok(repeatInsertOutcome.cause !== undefined && !(repeatInsertOutcome.cause instanceof Error) && repeatInsertOutcome.cause.kind === "store");
  assert.ok(repeatInsertOutcome.cause.error instanceof D1Failed);
  assert.equal(repeatInsertOutcome.cause.error.operation, "event-repeat.insertIgnore");
  assert.equal(repeatInsertOutcome.cause.error.cause, repeatInsertBoom);
});
