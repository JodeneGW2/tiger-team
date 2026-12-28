import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { chatTool, type ChatContract } from "../src/capabilities/chat-tool.ts";
import { InvalidInput, RequestTime, strictFields, type Capability, type Contract, type FailureOf, type Stop } from "../src/capabilities/contract.ts";
import {
  cancelRaidSeriesAction,
  cancelRunAction,
  createRunAction,
  deleteRunAction,
  editRunAction,
  guildRunsAction,
  joinRunAction,
  publishRunAction,
  rescheduleRunAction,
} from "../src/capabilities/event-actions.ts";
import { EventCancelAccess, EventCancelInput, EventCancelOwner, EventCancelRequest, eventCancel } from "../src/capabilities/event-cancel.ts";
import { EventCancelSeriesAccess, EventCancelSeriesInput, EventCancelSeriesRequest, eventCancelSeries } from "../src/capabilities/event-cancel-series.ts";
import { EventDeleteAccess, EventDeleteInput, EventDeleteOwner, EventDeleteRequest, eventDelete } from "../src/capabilities/event-delete.ts";
import { EventEditAccess, EventEditInput, EventEditOwner, EventEditRequest, eventEdit } from "../src/capabilities/event-edit.ts";
import { EventPublishAccess, EventPublishInput, EventPublishOwner, EventPublishRequest, eventPublish } from "../src/capabilities/event-publish.ts";
import { EventRescheduleAccess, EventRescheduleInput, EventRescheduleOwner, EventRescheduleRequest, eventReschedule } from "../src/capabilities/event-reschedule.ts";
import { CreateInput, EditInput, ListInput } from "../src/capabilities/events-inputs.ts";
import {
  CANCEL_RUN_INVALID_MESSAGE,
  CallerRefused,
  JOIN_RUN_INVALID_MESSAGE,
  RunBoard,
  RunCaller,
  RunChanges,
  RunRequest,
  RunRules,
  type Run,
  type RunDetails,
  type RunDraft,
  type RunMember,
  type RunMove,
  type RunServices,
} from "../src/capabilities/events.ts";
import { RaidCancel } from "../src/capabilities/raid-cancel.ts";
import { RaidSignup } from "../src/capabilities/signups.ts";

import { runCapability as run, runFake } from "./run-effect.ts";

const EVENT_ID = "abcdef0123456789";

const NOW = "2026-11-08T18:00:00.000Z";

const CHANNEL_ID = "300000000000000001";

const ACTOR: RunMember = {
  memberId: "400000000000000001",
  displayName: "Synthetic Tester",
  roles: [],
  canManage: true,
  isOwner: false,
};

const ALL_ACTIONS = [
  guildRunsAction,
  joinRunAction,
  rescheduleRunAction,
  editRunAction,
  cancelRunAction,
  deleteRunAction,
  publishRunAction,
  cancelRaidSeriesAction,
  createRunAction,
] as const;


const INVALID_MESSAGES = {
  guild_runs: "period is upcoming, past, drafts or scheduled.",
  reschedule_run: "Give eventId and version from guild_runs, date YYYY-MM-DD and time HH:MM. Nothing was changed.",
  edit_run: "Give eventId and version from guild_runs, and the title, notes, groupLimit, roles, kind, official, optional, raidSize, raidRoles, postDate, postTime or postNow to change. Nothing was changed.",
  delete_run: "Give eventId and version from guild_runs, and confirm true after the member says yes. Nothing was changed.",
  publish_run: "Give eventId and version from guild_runs with period drafts. Nothing was changed.",
  cancel_raid_series: "Give the eventId of one week of the raid from guild_runs. Nothing was changed.",
  create_run: "Give kind (dungeon, battleground or raid), a title, date YYYY-MM-DD and time HH:MM. A raid also needs raidSize (10 to 40). Nothing was created.",
} as const;

function parseJson(raw: string): Schema.Json {
  return Schema.decodeUnknownSync(Schema.Json)(JSON.parse(raw));
}

function withInherited(proto: Schema.JsonObject, base: Schema.JsonObject = {}): Schema.Json {
  const carrier: Schema.Json = Object.assign(Object.create(proto), base);

  return carrier;
}

function withInheritedExtra(base: Schema.JsonObject): Schema.Json {
  return withInherited({ extra: 1 }, base);
}

function nullProto(base: Schema.JsonObject): Schema.JsonObject {
  const carrier: Schema.JsonObject = Object.assign(Object.create(null), base);

  return carrier;
}

async function expectInvalid<C extends Contract, R, E extends FailureOf<C> | Stop, P>(
  action: Capability<C, R, E>,
  payloads: readonly Schema.Json[],
  services: Context.Context<P>,
  message: string,
): Promise<void> {
  for (const payload of payloads) {
    const result = await run(action, payload, services);

    assert.ok(Result.isFailure(result) && result.failure instanceof InvalidInput, `${action.contract.name} ${JSON.stringify(payload)}`);
    assert.equal(result.failure.message, message, `${action.contract.name} message`);
    assert.equal(result.failure.cause, undefined, `${action.contract.name} cause`);
  }
}

async function expectChatRejects<C extends ChatContract, R, E extends FailureOf<C> | Stop, P>(
  action: Capability<C, R, E>,
  services: Context.Context<P>,
  message: string,
): Promise<void> {
  const tool = chatTool(action, services);

  for (const raw of ["", "   ", "{bad", "null", "[]", '{"extra":1}']) {
    assert.equal(await runFake(tool.run(raw)), JSON.stringify({ error: message }), `${action.contract.name} ${raw}`);
  }
}

function sampleRun(): Run {
  return {
    event: {
      id: EVENT_ID,
      version: 2,
      kind: "dungeon",
      title: "Deadmines",
      status: "published",
      startsAt: "2026-11-10T01:00:00.000Z",
      endsAt: "2026-11-10T03:00:00.000Z",
      timeZone: "America/Chicago",
      channelId: CHANNEL_ID,
      creatorId: ACTOR.memberId,
      publishAt: null,
      capacity: 5,
      description: "",
      options: [{ id: "tank", label: "Tank", capacity: 1 }],
      attendees: [],
    },
    held: false,
    signupOpen: true,
  };
}

function unexpectedRaidCall(): never {
  assert.fail("An event input reached a raid service.");
}

function makeRunServices(options: {
  readonly actorEffect?: Effect.Effect<RunMember, CallerRefused>;
  readonly onMove?: (move: RunMove) => void;
  readonly onEdit?: (details: RunDetails) => void;
  readonly onCreate?: (draft: RunDraft, key: string) => void;
} = {}) {
  let serviceCalls = 0;

  const touch = () => {
    serviceCalls += 1;
  };

  const services: Context.Context<RunServices> = Context.make(RequestTime, { now: NOW }).pipe(
    Context.add(RunCaller, {
      actor: Effect.suspend(() => {
        touch();

        return options.actorEffect ?? Effect.succeed(ACTOR);
      }),
    }),
    Context.add(RunBoard, {
      page: () => Effect.sync(() => {
        touch();

        return { runs: [], more: false };
      }),
      memberChannel: Effect.succeed(false),
    }),
    Context.add(RunRules, {
      discordTime: (instant, style) => `<t:${Math.floor(Date.parse(instant) / 1_000)}:${style}>`,
      zoneTime: instant => instant,
      memberRun: () => true,
    }),
    Context.add(RunChanges, {
      reschedule: job => Effect.sync(() => {
        touch();
        options.onMove?.(job.move);

        return sampleRun();
      }),
      edit: job => Effect.sync(() => {
        touch();
        options.onEdit?.(job.details);

        return sampleRun();
      }),
      cancel: () => Effect.sync(() => {
        touch();

        return sampleRun();
      }),
      cancelSeries: () => Effect.sync(() => {
        touch();

        return sampleRun();
      }),
      publish: () => Effect.sync(() => {
        touch();

        return sampleRun();
      }),
      remove: () => Effect.sync(() => {
        touch();

        return sampleRun();
      }),
      join: () => Effect.sync(() => {
        touch();

        return { actor: ACTOR, run: sampleRun(), outcome: "confirmed" as const, signup: { role: "Tank", status: "confirmed" as const } };
      }),
      create: job => Effect.sync(() => {
        touch();
        options.onCreate?.(job.draft, job.key);

        return sampleRun();
      }),
    }),
    Context.add(RaidCancel, {
      inspectEvent: () => Effect.sync(() => {
        touch();

        return { kind: "non_official" as const };
      }),
      isServingOfficer: () => Effect.succeed(true),
      recordEventCancel: () => Effect.die(new Error("unexpected recordEventCancel")),
      authorizeOfficer: unexpectedRaidCall,
      raid: unexpectedRaidCall,
      isHeld: unexpectedRaidCall,
      cancel: unexpectedRaidCall,
      postNotice: unexpectedRaidCall,
    }),
    Context.add(RaidSignup, {
      raid: unexpectedRaidCall,
      label: unexpectedRaidCall,
      previous: unexpectedRaidCall,
      hasEvent: unexpectedRaidCall,
      withdraw: unexpectedRaidCall,
      character: unexpectedRaidCall,
      signup: unexpectedRaidCall,
    }),
    Context.add(RunRequest, { requestId: "req-1", callId: "call-1", optionalRaidsChannelId: undefined }),
  );

  return { services, calls: () => serviceCalls };
}

function makeDirectServices(options: { readonly cancelled?: boolean; readonly published?: boolean; readonly defect?: Error } = {}) {
  let authorizeCalls = 0;
  let ownerCalls = 0;

  const failDefect = options.defect;

  const cancelServices = Context.make(EventCancelRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(EventCancelAccess, {
      authorize: () => Effect.suspend(() => {
        authorizeCalls += 1;

        if (failDefect !== undefined) return Effect.die(failDefect);

        return Effect.succeed({
          actor: ACTOR,
          event: { id: EVENT_ID, version: 3, status: options.cancelled === true ? "cancelled" as const : "published" as const },
        });
      }),
    }),
    Context.add(EventCancelOwner, {
      cancel: () => Effect.suspend(() => {
        ownerCalls += 1;

        return Effect.succeed({ event: { id: EVENT_ID, version: 4, status: "cancelled" as const } });
      }),
    }),
  );

  const seriesServices = Context.make(EventCancelSeriesRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(EventCancelSeriesAccess, {
      authorize: () => Effect.sync(() => {
        authorizeCalls += 1;

        return {
          actor: ACTOR,
          channel: { id: CHANNEL_ID },
          event: { id: EVENT_ID, version: 3, status: "published" as const, channelId: CHANNEL_ID, seriesId: "1111111111111111" },
          cancel: () => Effect.sync(() => {
            ownerCalls += 1;

            return { id: EVENT_ID, version: 4, status: "cancelled" as const, channelId: CHANNEL_ID, seriesId: "1111111111111111" };
          }),
        };
      }),
    }),
  );

  const deleteServices = Context.make(EventDeleteRequest, { source: "chat" }).pipe(
    Context.add(EventDeleteAccess, {
      authorize: () => Effect.sync(() => {
        authorizeCalls += 1;

        return {
          actor: ACTOR,
          channel: { id: CHANNEL_ID },
          event: { id: EVENT_ID, version: 3, kind: "dungeon" as const, status: "cancelled" as const, channelId: CHANNEL_ID, creatorId: ACTOR.memberId, unofficial: false },
        };
      }),
      hasCalendarCopies: () => Effect.succeed(false),
    }),
    Context.add(EventDeleteOwner, {
      remove: () => Effect.sync(() => {
        ownerCalls += 1;

        return { removed: true as const };
      }),
    }),
  );

  const editServices = Context.make(EventEditRequest, { source: "guild_run", mode: "run" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(EventEditAccess, {
      authorize: () => Effect.sync(() => {
        authorizeCalls += 1;

        return {
          actor: ACTOR,
          channel: { id: CHANNEL_ID },
          event: {
            id: EVENT_ID,
            version: 3,
            kind: "dungeon" as const,
            status: "published" as const,
            creatorId: ACTOR.memberId,
            channelId: CHANNEL_ID,
            title: "Deadmines",
            startsAt: "2026-11-10T01:00:00.000Z",
            unofficial: false,
            publishAt: null,
          },
        };
      }),
      checkOfficialChannel: () => Effect.void,
      checkSettings: () => Effect.void,
    }),
    Context.add(EventEditOwner, {
      prepare: () => Effect.sync(() => {
        ownerCalls += 1;

        return { kind: "unchanged" as const };
      }),
      edit: () => Effect.die(new Error("unexpected edit")),
    }),
  );

  const publishServices = Context.make(EventPublishRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(EventPublishAccess, {
      authorize: () => Effect.sync(() => {
        authorizeCalls += 1;

        return {
          actor: ACTOR,
          channel: { id: CHANNEL_ID },
          event: { id: EVENT_ID, version: 3, status: options.published === true ? "published" as const : "draft" as const, channelId: CHANNEL_ID },
        };
      }),
    }),
    Context.add(EventPublishOwner, {
      publish: () => Effect.sync(() => {
        ownerCalls += 1;

        return { event: { id: EVENT_ID, version: 4, status: "published" as const, channelId: CHANNEL_ID } };
      }),
    }),
  );

  const rescheduleServices = Context.make(EventRescheduleRequest, { source: "chat" }).pipe(
    Context.add(RequestTime, { now: NOW }),
    Context.add(EventRescheduleAccess, {
      authorize: () => Effect.sync(() => {
        authorizeCalls += 1;

        return {
          actor: ACTOR,
          event: {
            id: EVENT_ID,
            version: 3,
            status: "published" as const,
            startsAt: "2026-11-10T01:00:00.000Z",
            endsAt: "2026-11-10T03:00:00.000Z",
            timeZone: "America/Chicago",
          },
        };
      }),
      checkSettings: () => Effect.void,
    }),
    Context.add(EventRescheduleOwner, {
      prepare: () => Effect.sync(() => {
        ownerCalls += 1;

        return { publishAt: null, valid: true };
      }),
      edit: () => Effect.die(new Error("unexpected edit")),
    }),
  );

  return {
    cancelServices,
    seriesServices,
    deleteServices,
    editServices,
    publishServices,
    rescheduleServices,
    counts: () => ({ authorizeCalls, ownerCalls }),
  };
}

test("event catalogs preserve contract parameters, keyword order and officer access", () => {
  const member = new Map(agentToolDefinitions("member").map(entry => [entry.function.name, entry]));
  const officer = new Map(agentToolDefinitions("officer").map(entry => [entry.function.name, entry]));

  for (const action of ALL_ACTIONS) {
    const name = action.contract.name;
    const paramsJson = JSON.stringify(action.contract.parameters);

    assert.equal(paramsJson.includes('"$ref"'), false, `${name} must not emit $ref`);
    assert.equal(paramsJson.includes('"$defs"'), false, `${name} must not emit $defs`);
    assert.equal(JSON.stringify(officer.get(name)?.function.parameters), paramsJson, `${name} officer catalog`);

    if (name === "publish_run") {
      assert.equal(member.has(name), false, "publish_run is officer-only");
    } else {
      assert.equal(JSON.stringify(member.get(name)?.function.parameters), paramsJson, `${name} member catalog`);
    }
  }


  const editParams = JSON.stringify(editRunAction.contract.parameters);
  const createParams = JSON.stringify(createRunAction.contract.parameters);

  assert.ok(editParams.includes('"postNow":{"type":"boolean","const":true,'));
  assert.ok(editParams.includes('"notes":{"type":"string","maxLength":2000,'));
  assert.ok(createParams.includes('"notes":{"type":"string","maxLength":2000,'));
});

test("event chat actions pin validation bounds, strict nested keys, trimming, Unicode, duplicates, and messages", async () => {
  const ctx = makeRunServices();

  await expectInvalid(
    guildRunsAction,
    [null, [], "upcoming", 1, { period: "all" }, { period: null }, { extra: 1 }, parseJson('{"__proto__":{"a":1}}'), parseJson('{"constructor":{}}'), parseJson('{"prototype":{}}'), withInheritedExtra({})],
    ctx.services,
    INVALID_MESSAGES.guild_runs,
  );
  await expectInvalid(
    rescheduleRunAction,
    [
      { eventId: EVENT_ID, version: 0, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: -0, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: -1, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: 1.5, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: "1", date: "2026-11-10", time: "19:00" },
      { eventId: `${EVENT_ID}\n`, version: 1, date: "2026-11-10", time: "19:00" },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10\n", time: "19:00" },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00\n" },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", timeZone: "" },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", timeZone: "😀".repeat(65) },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", durationMinutes: 14 },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", durationMinutes: 1_441 },
      { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", durationMinutes: 15.5 },
      parseJson(`{"eventId":"${EVENT_ID}","version":1,"date":"2026-11-10","time":"19:00","__proto__":{"a":1}}`),
      withInheritedExtra({ eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00" }),
    ],
    ctx.services,
    INVALID_MESSAGES.reschedule_run,
  );
  await expectInvalid(
    editRunAction,
    [
      { eventId: EVENT_ID, version: 0, title: "Hi" },
      { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1, title: "Hi" },
      { eventId: EVENT_ID, version: 1, postNow: false },
      { eventId: EVENT_ID, version: 1, postNow: "true" },
      { eventId: EVENT_ID, version: 1, title: "\u00A0" },
      { eventId: EVENT_ID, version: 1, title: `  ${"😀".repeat(121)}  ` },
      { eventId: EVENT_ID, version: 1, notes: `  ${"😀".repeat(2_001)}  ` },
      { eventId: EVENT_ID, version: 1, groupLimit: 0 },
      { eventId: EVENT_ID, version: 1, groupLimit: 501 },
      { eventId: EVENT_ID, version: 1, raidSize: 9 },
      { eventId: EVENT_ID, version: 1, raidSize: 41 },
      { eventId: EVENT_ID, version: 1, raidRoles: { tanks: 0, healers: 1, dps: 1 } },
      { eventId: EVENT_ID, version: 1, raidRoles: { tanks: 1, healers: 1, dps: 41 } },
      { eventId: EVENT_ID, version: 1, raidRoles: { tanks: 1, healers: 1, dps: 1, extra: 1 } },
      parseJson(`{"eventId":"${EVENT_ID}","version":1,"raidRoles":{"tanks":1,"healers":1,"dps":1,"__proto__":{"a":1}}}`),
      { eventId: EVENT_ID, version: 1, raidRoles: withInheritedExtra({ tanks: 1, healers: 1, dps: 1 }) },
      { eventId: EVENT_ID, version: 1, roles: [] },
      { eventId: EVENT_ID, version: 1, roles: [{ label: "A", capacity: null }, { label: "B", capacity: null }, { label: "C", capacity: null }, { label: "D", capacity: null }, { label: "E", capacity: null }] },
      { eventId: EVENT_ID, version: 1, roles: [{ label: "A" }] },
      { eventId: EVENT_ID, version: 1, roles: [{ label: "   ", capacity: null }] },
      { eventId: EVENT_ID, version: 1, roles: [{ label: "😀".repeat(61), capacity: null }] },
      { eventId: EVENT_ID, version: 1, roles: [{ label: "A", capacity: null, extra: 1 }] },
      parseJson(`{"eventId":"${EVENT_ID}","version":1,"roles":[{"label":"A","capacity":null,"__proto__":{"a":1}}]}`),
      { eventId: EVENT_ID, version: 1, kind: "general" },
    ],
    ctx.services,
    INVALID_MESSAGES.edit_run,
  );
  await expectInvalid(
    deleteRunAction,
    [
      { eventId: EVENT_ID, version: 0, confirm: true },
      { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1 },
      { eventId: EVENT_ID, version: 1, confirm: "true" },
      { eventId: EVENT_ID, version: 1, extra: true },
    ],
    ctx.services,
    INVALID_MESSAGES.delete_run,
  );
  await expectInvalid(
    publishRunAction,
    [
      { eventId: EVENT_ID, version: 0 },
      { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1 },
      { eventId: EVENT_ID.slice(0, 15), version: 1 },
      { eventId: `${EVENT_ID}0`, version: 1 },
      { eventId: EVENT_ID.toUpperCase(), version: 1 },
      { eventId: EVENT_ID, version: 1, extra: true },
    ],
    ctx.services,
    INVALID_MESSAGES.publish_run,
  );
  await expectInvalid(
    cancelRaidSeriesAction,
    [
      {},
      { eventId: `${EVENT_ID}\n` },
      { eventId: EVENT_ID, version: 1 },
      parseJson(`{"eventId":"${EVENT_ID}","__proto__":{"a":1}}`),
    ],
    ctx.services,
    INVALID_MESSAGES.cancel_raid_series,
  );
  await expectInvalid(
    createRunAction,
    [
      { kind: "general", title: "Hi", date: "2026-11-10", time: "19:00" },
      { kind: "event", title: "   ", date: "2026-11-10", time: "19:00" },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", channel: "   " },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", channel: "😀".repeat(101) },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "Tank" }, { label: "  tank  " }] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "É" }, { label: "é" }] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "😀".repeat(61) }] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "A", capacity: 0 }] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "A", capacity: 501 }] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "A", extra: 1 }] },
      parseJson('{"kind":"event","title":"Hi","date":"2026-11-10","time":"19:00","signupOptions":[{"label":"A","__proto__":{"a":1}}]}'),
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [withInheritedExtra({ label: "A" })] },
      { kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "1" }, { label: "2" }, { label: "3" }, { label: "4" }, { label: "5" }] },
    ],
    ctx.services,
    INVALID_MESSAGES.create_run,
  );

  assert.equal(ctx.calls(), 0, "invalid inputs must not touch any service");
});

test("event chat actions preserve decoded trims, Unicode bounds, null-prototype objects, and duplicate edit roles", async () => {
  const moves: RunMove[] = [];
  const edits: RunDetails[] = [];
  const creates: { readonly draft: RunDraft; readonly key: string }[] = [];

  const ctx = makeRunServices({
    onMove: move => moves.push(move),
    onEdit: details => edits.push(details),
    onCreate: (draft, key) => creates.push({ draft, key }),
  });

  const emoji64 = "😀".repeat(64);
  const emoji60 = "😀".repeat(60);
  const emoji100 = "😀".repeat(100);
  const emoji120 = "😀".repeat(120);
  const emoji2000 = "😀".repeat(2_000);

  const moved = await run(rescheduleRunAction, nullProto({
    eventId: EVENT_ID,
    version: Number.MAX_SAFE_INTEGER,
    date: "2026-11-10",
    time: "19:00",
    timeZone: "   ",
    durationMinutes: 15,
  }), ctx.services);

  assert.ok(Result.isSuccess(moved));

  const movedMax = await run(rescheduleRunAction, {
    eventId: EVENT_ID,
    version: 1,
    date: "2026-11-10",
    time: "19:00",
    timeZone: emoji64,
    durationMinutes: 1_440,
  }, ctx.services);

  assert.ok(Result.isSuccess(movedMax));
  assert.deepEqual(moves, [
    { date: "2026-11-10", time: "19:00", timeZone: "   ", durationMinutes: 15 },
    { date: "2026-11-10", time: "19:00", timeZone: emoji64, durationMinutes: 1_440 },
  ]);

  const edited = await run(editRunAction, {
    eventId: EVENT_ID,
    version: 1,
    title: `\u00A0${emoji120}\uFEFF`,
    notes: "   ",
    groupLimit: null,
    postNow: true,
    raidSize: 10,
    raidRoles: nullProto({ tanks: 1, healers: 1, dps: 40 }),
    roles: [{ label: "  Tank  ", capacity: 1 }, { label: "tank", capacity: 500 }, { label: emoji60, capacity: null }],
    kind: "event",
    official: false,
    optional: false,
  }, ctx.services);

  assert.ok(Result.isSuccess(edited));
  assert.equal(edits[0]?.title, emoji120);
  assert.equal(edits[0]?.description, "");
  assert.deepEqual(edits[0]?.roles, [
    { label: "Tank", capacity: 1 },
    { label: "tank", capacity: 500 },
    { label: emoji60, capacity: null },
  ]);

  const createPayload = {
    kind: "event" as const,
    title: "  Raid Night  ",
    notes: `  ${emoji2000}  `,
    date: "2026-11-10",
    time: "19:00",
    channel: `  ${emoji100}  `,
    signupOptions: [{ label: "  Attend  " }, { label: "Maybe", capacity: null }, { label: "Late", capacity: 500 }],
    groupLimit: 500,
    thread: true,
    reminder: false,
  };

  assert.ok(Result.isSuccess(await run(createRunAction, createPayload, ctx.services)));
  assert.ok(Result.isSuccess(await run(createRunAction, createPayload, ctx.services)));
  assert.equal(creates.length, 2);
  assert.equal(creates[0]?.draft.title, "Raid Night");
  assert.equal(creates[0]?.draft.description, emoji2000);
  assert.equal(creates[0]?.draft.general?.channel, emoji100);
  assert.equal(creates[0]?.key, creates[1]?.key, "repeated create_run produces the same replay key");
});

test("chatTool preserves blank handling, join_run and cancel_run UTF-16 trimmedRange rules, and permissions", async () => {
  const denied = makeRunServices({ actorEffect: Effect.fail(new CallerRefused({ reason: "membership", message: "Members only." })) });
  const listTool = chatTool(guildRunsAction, denied.services);

  assert.equal(await runFake(listTool.run("")), '{"error":"Members only."}');
  assert.equal(await runFake(listTool.run("   ")), '{"error":"Members only."}');
  assert.equal(await runFake(listTool.run('{"__proto__":{"admin":true}}')), '{"error":"Members only."}');
  assert.equal(denied.calls(), 3);

  const unused = makeRunServices();

  await expectChatRejects(rescheduleRunAction, unused.services, INVALID_MESSAGES.reschedule_run);
  await expectChatRejects(editRunAction, unused.services, INVALID_MESSAGES.edit_run);
  await expectChatRejects(deleteRunAction, unused.services, INVALID_MESSAGES.delete_run);
  await expectChatRejects(publishRunAction, unused.services, INVALID_MESSAGES.publish_run);
  await expectChatRejects(cancelRaidSeriesAction, unused.services, INVALID_MESSAGES.cancel_raid_series);
  await expectChatRejects(createRunAction, unused.services, INVALID_MESSAGES.create_run);

  const joinTool = chatTool(joinRunAction, unused.services);
  const cancelTool = chatTool(cancelRunAction, unused.services);

  assert.equal(await runFake(joinTool.run(JSON.stringify({ eventId: EVENT_ID, option: "😀".repeat(31) }))), JSON.stringify({ error: JOIN_RUN_INVALID_MESSAGE }));
  assert.equal(await runFake(joinTool.run(JSON.stringify({ eventId: EVENT_ID, option: "Tank", withdraw: true }))), JSON.stringify({ error: JOIN_RUN_INVALID_MESSAGE }));
  assert.equal(await runFake(joinTool.run(`{"eventId":"${EVENT_ID}","__proto__":{"admin":true}}`)), JSON.stringify({ error: JOIN_RUN_INVALID_MESSAGE }));
  assert.equal(await runFake(cancelTool.run(JSON.stringify({ eventId: EVENT_ID, version: 1, reason: "😀".repeat(101) }))), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
  assert.equal(await runFake(cancelTool.run(JSON.stringify({ raid: 1, eventId: EVENT_ID, version: 1, reason: "x" }))), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
  assert.equal(await runFake(cancelTool.run(`{"eventId":"${EVENT_ID}","version":1,"__proto__":{"admin":true}}`)), JSON.stringify({ error: CANCEL_RUN_INVALID_MESSAGE }));
  assert.equal(unused.calls(), 0);

  const accepted = makeRunServices();

  assert.ok(Result.isSuccess(await run(joinRunAction, { eventId: EVENT_ID, option: `  ${"😀".repeat(30)}  ` }, accepted.services)));
  assert.ok(Result.isSuccess(await run(cancelRunAction, { eventId: EVENT_ID, version: 1, reason: `  ${"😀".repeat(100)}  ` }, accepted.services)));
});

test("direct event capabilities pin strict nested keys, version bounds, replay unchanged, and defects", async () => {
  const unused = makeDirectServices();

  const badVersioned: readonly Schema.Json[] = [
    { eventId: EVENT_ID, version: 0 },
    { eventId: EVENT_ID, version: -0 },
    { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1 },
    parseJson(`{"eventId":"${EVENT_ID}","version":1,"__proto__":{"a":1}}`),
    parseJson(`{"eventId":"${EVENT_ID}","version":1,"constructor":{}}`),
    parseJson(`{"eventId":"${EVENT_ID}","version":1,"prototype":{}}`),
    withInheritedExtra({ eventId: EVENT_ID, version: 1 }),
    withInherited(nullProto({ extra: 1 }), { eventId: EVENT_ID, version: 1 }),
  ];

  for (const payload of badVersioned) {
    const cancelRes = await run(eventCancel, payload, unused.cancelServices);
    const deleteRes = await run(eventDelete, payload, unused.deleteServices);
    const publishRes = await run(eventPublish, payload, unused.publishServices);
    const editRes = await run(eventEdit, payload, unused.editServices);

    assert.ok(Result.isFailure(cancelRes) && cancelRes.failure instanceof InvalidInput);
    assert.ok(Result.isFailure(deleteRes) && deleteRes.failure instanceof InvalidInput);
    assert.ok(Result.isFailure(publishRes) && publishRes.failure instanceof InvalidInput);
    assert.ok(Result.isFailure(editRes) && editRes.failure instanceof InvalidInput);
  }

  for (const payload of [
    parseJson(`{"eventId":"${EVENT_ID}","__proto__":{"a":1}}`),
    withInheritedExtra({ eventId: EVENT_ID }),
  ]) {
    const res = await run(eventCancelSeries, payload, unused.seriesServices);

    assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput);
  }

  for (const payload of [
    { eventId: EVENT_ID, version: 1, raidRoles: { tanks: 1, healers: 1, dps: 1, extra: 1 } },
    parseJson(`{"eventId":"${EVENT_ID}","version":1,"roles":[{"label":"A","capacity":null,"__proto__":{"a":1}}]}`),
    { eventId: EVENT_ID, version: 1, title: "😀".repeat(121) },
  ]) {
    const res = await run(eventEdit, payload, unused.editServices);

    assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput);
  }

  for (const payload of [
    { eventId: EVENT_ID, version: Number.MAX_SAFE_INTEGER + 1, date: "2026-11-10", time: "19:00" },
    { eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", timeZone: "😀".repeat(65) },
    parseJson(`{"eventId":"${EVENT_ID}","version":1,"date":"2026-11-10","time":"19:00","__proto__":{"a":1}}`),
  ]) {
    const res = await run(eventReschedule, payload, unused.rescheduleServices);

    assert.ok(Result.isFailure(res) && res.failure instanceof InvalidInput);
  }

  assert.deepEqual(unused.counts(), { authorizeCalls: 0, ownerCalls: 0 });

  const replay = makeDirectServices({ cancelled: true, published: true });
  const cancelledAgain = await run(eventCancel, nullProto({ eventId: EVENT_ID, version: 3 }), replay.cancelServices);
  const publishedAgain = await run(eventPublish, nullProto({ eventId: EVENT_ID, version: 3 }), replay.publishServices);

  assert.ok(Result.isSuccess(cancelledAgain) && cancelledAgain.success.outcome === "unchanged");
  assert.ok(Result.isSuccess(publishedAgain) && publishedAgain.success.outcome === "unchanged");
  assert.deepEqual(replay.counts(), { authorizeCalls: 2, ownerCalls: 0 });

  const boom = new Error("synthetic owner defect");
  const failing = makeDirectServices({ defect: boom });

  await assert.rejects(run(eventCancel, { eventId: EVENT_ID, version: 3 }, failing.cancelServices), error => error === boom);
});

test("event inputs reject inherited properties and enforce JSON and encoding bounds", async () => {
  const unusedRuns = makeRunServices();
  const inheritedPeriodResult = await run(guildRunsAction, withInherited({ period: "upcoming" }), unusedRuns.services);

  assert.ok(Result.isFailure(inheritedPeriodResult) && inheritedPeriodResult.failure instanceof InvalidInput);
  assert.equal(inheritedPeriodResult.failure.message, INVALID_MESSAGES.guild_runs);
  assert.equal(unusedRuns.calls(), 0);

  assert.throws(() => Schema.decodeUnknownSync(EventCancelInput, strictFields)(withInherited({ eventId: EVENT_ID, version: 1 })));
  assert.throws(() => Schema.decodeUnknownSync(EventCancelSeriesInput, strictFields)(withInherited({ eventId: EVENT_ID })));
  assert.throws(() => Schema.decodeUnknownSync(EventDeleteInput, strictFields)(new Date()));
  assert.throws(() => Schema.decodeUnknownSync(EventPublishInput, strictFields)({ eventId: EVENT_ID, version: Number.NaN }));
  assert.throws(() => Schema.decodeUnknownSync(EventPublishInput, strictFields)({ eventId: EVENT_ID, version: Number.POSITIVE_INFINITY }));
  assert.throws(() => Schema.decodeUnknownSync(EventRescheduleInput, strictFields)({ eventId: EVENT_ID, version: 1, date: "2026-11-10", time: "19:00", timeZone: undefined }));
  assert.throws(() => Schema.decodeUnknownSync(EventEditInput, strictFields)({ eventId: EVENT_ID, version: 1, title: undefined }));

  assert.throws(
    () => Schema.decodeUnknownSync(CreateInput, strictFields)({ kind: "event", title: "Hi", date: "2026-11-10", time: "19:00", signupOptions: [{ label: "Tank" }, { label: "  tank  " }] }),
    /Each signup option needs its own label\./u,
  );

  assert.deepEqual(Schema.encodeSync(EditInput, strictFields)({ eventId: EVENT_ID, version: 1, title: "Raid" }), { eventId: EVENT_ID, version: 1, title: "Raid" });
  assert.deepEqual(Schema.encodeSync(EventEditInput, strictFields)({ eventId: EVENT_ID, version: 1, title: "Raid" }), { eventId: EVENT_ID, version: 1, title: "Raid" });
  assert.throws(() => Schema.encodeSync(EditInput, strictFields)({ eventId: EVENT_ID, version: 1, title: "  Raid  " }), { name: "SchemaError" });
  assert.throws(() => Schema.encodeSync(EventEditInput, strictFields)({ eventId: EVENT_ID, version: 1, notes: "  Note  " }), { name: "SchemaError" });
  assert.deepEqual(Schema.decodeUnknownSync(ListInput, strictFields)(nullProto({ period: "drafts" })), { period: "drafts" });
});
