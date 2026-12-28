import assert from "node:assert/strict";
import { loadEventObject } from "../event-object-fixture.ts";
import { after, describe, it, type TestContext } from "node:test";
import * as Schema from "effect/Schema";
import { createFSM } from "xstate/fsm";
import { DISCORD_POST_MARKER_PREFIX } from "@tiger/core/discord";
import {
  canBeginEventRemoval,
  canEditCardPublishAt,
  canExpireUnconfirmedEvent,
  canTransitionEventStatus,
  cardAttemptStartedAt,
  cardKeyNames,
  cardMachine,
  CardState,
  cardStateOf,
  cardStates,
  cardUnconfirmedVersion,
  cardWrites,
  deletionSqlValue,
  deletionStateOf,
  deliveryRunMachine,
  DeliveryRunState,
  deliveryRunStates,
  EventDeletionState,
  EventSnapshotStatus,
  eventStatusMachine,
  eventStatusOf,
  EventStatusState,
  eventStatusStates,
  hasStaleCardAttempt,
  isCardConfirmedPosted,
  isCardPosted,
  parsePositiveCardNumber,
  stepCard,
  stepDeliveryRun,
  stepEventStatus,
  StoredCardKeys,
  type CardEvent,
  type CardKeySlot,
  type CardKeyWritePlan,
  type DeliveryRunEvent,
  type EventStatusEvent,
} from "@tiger/core/lifecycle/event-delivery";
import { next, sourcesOf } from "@tiger/core/lifecycle/table";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { workerEnv } from "../scheduled-env.ts";
import { decodeEventInput } from "../../src/events-domain.ts";
import { EventStore, type EventSql } from "../../src/events-store.ts";
import type { Env } from "../../src/index.ts";
import { sqliteEventSql } from "../event-store-fixture.ts";

const EventObject = await loadEventObject({ after });

const GUILD = "200000000000000001";

const CHANNEL = "300000000000000001";

const OFFICERS_CHANNEL = "300000000000000002";

const BOT_ID = "100000000000000099";

const OFFICER_ID = "100000000000000001";

const MEMBER_ID = "100000000000000002";

const SECRET = "synthetic-event-delivery-secret-32";

const EVENT_STATUS_STATES: readonly EventStatusState[] = ["draft", "published", "cancelled", "removing", "removed"];

const EVENT_STATUS_EVENTS: readonly EventStatusEvent["type"][] = ["publish", "cancel", "beginRemoval", "finishRemoval"];

const CARD_STATES: readonly CardState[] = ["none", "attempting", "posted", "unconfirmed", "lost"];

const CARD_EVENTS: readonly CardEvent["type"][] = [
  "attemptStarted",
  "answered",
  "refused",
  "noAnswer",
  "recovered",
  "staleFound",
  "officerConfirmed",
  "officerReposts",
  "gone",
];

const DELIVERY_RUN_STATES: readonly DeliveryRunState[] = ["idle", "running", "rerunQueued"];

const DELIVERY_RUN_EVENTS: readonly DeliveryRunEvent["type"][] = ["wake", "passDone", "passFailed"];

function readStoredCardKeys(sql: EventSql, eventId: string): StoredCardKeys {
  const names = cardKeyNames(eventId);

  const read = (key: string): string | null =>
    sql.exec<{ result_ref: string }>("SELECT result_ref FROM event_posts WHERE job_key = ?", key).toArray()[0]?.result_ref ?? null;

  return {
    card: read(names.card),
    posted: read(names.posted),
    attempt: read(names.attempt),
    nonce: read(names.nonce),
    unconfirmed: read(names.unconfirmed),
  };
}

function countCardPostAttempts(sql: EventSql, eventId: string): number {
  return sql.exec<{ count: number }>(
    "SELECT COUNT(*) AS count FROM event_post_attempts WHERE job_key = ?",
    cardKeyNames(eventId).card,
  ).toArray()[0]?.count ?? 0;
}

function applyPlanToSnapshot(before: StoredCardKeys, plan: CardKeyWritePlan): StoredCardKeys {
  const slots: Record<CardKeySlot, string | null> = { ...before };

  for (const slot of ["card", "posted", "attempt", "nonce", "unconfirmed"] as const) {
    const value = plan.set[slot];

    if (value !== undefined) slots[slot] = value;
  }

  for (const slot of plan.forget) {
    slots[slot] = null;
  }

  return slots;
}

function createGate() {
  let resolveStarted: (() => void) | undefined;
  let resolveRelease: (() => void) | undefined;

  const started = new Promise<void>(resolve => {
    resolveStarted = resolve;
  });

  const released = new Promise<void>(resolve => {
    resolveRelease = resolve;
  });

  return {
    started,
    enter: async () => {
      resolveStarted?.();
      await released;
    },
    release: () => {
      resolveRelease?.();
    },
  };
}

interface MockDiscordMessage {
  readonly id: string;
  readonly channel_id: string;
  readonly author: { readonly id: string };
  readonly content: string;
  readonly embeds?: readonly unknown[] | undefined;
}

function createEventObjectFixture(t: TestContext, options?: {
  readonly postModes?: readonly ("ok" | "refuse_403" | "fail_503" | "lost_503" | "hold_ok" | "hold_lost")[] | undefined;
  readonly hideHistory?: boolean | undefined;
}) {
  const { database, d1 } = openMigratedDatabase();
  const realFetch = globalThis.fetch;

  t.after(() => {
    globalThis.fetch = realFetch;
    database.close();
  });

  const sql = sqliteEventSql();
  const store = new EventStore(sql);
  let alarm: number | null = null;
  let alarmWriteCount = 0;
  const pending: Promise<void>[] = [];
  const messages = new Map<string, MockDiscordMessage[]>();
  const messagesByNonce = new Map<string, MockDiscordMessage>();
  const postModes = [...(options?.postModes ?? [])];
  const listModes: ("ok" | "forbid_403")[] = [];
  const patchMissing = new Set<string>();
  const hideHistory = options?.hideHistory === true;
  let nextMessageId = 740000000000000001n;
  let postCount = 0;
  let patchCount = 0;
  const holdGate = createGate();

  const channelList = (channelId: string): MockDiscordMessage[] => {
    const existing = messages.get(channelId);

    if (existing !== undefined) return existing;
    const created: MockDiscordMessage[] = [];
    messages.set(channelId, created);

    return created;
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const rawUrl = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = new URL(rawUrl);
    const pathname = url.pathname.replace(/^\/api\/v\d+/u, "");

    if (pathname === "/users/@me") {
      return Response.json({ id: BOT_ID });
    }

    if (pathname === `/guilds/${GUILD}/emojis`) {
      return Response.json([]);
    }

    const singleMessage = /^\/channels\/(?<channelId>\d+)\/messages\/(?<messageId>\d+)$/u.exec(pathname);

    if (singleMessage?.groups?.channelId !== undefined && singleMessage.groups.messageId !== undefined) {
      if (method === "PATCH") {
        patchCount += 1;

        if (patchMissing.has(singleMessage.groups.messageId)) {
          return Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });
        }

        return Response.json({ id: singleMessage.groups.messageId, channel_id: singleMessage.groups.channelId });
      }

      if (method === "DELETE") {
        return new Response(null, { status: 204 });
      }
    }

    const channelMessages = /^\/channels\/(?<channelId>\d+)\/messages$/u.exec(pathname);

    if (channelMessages?.groups?.channelId !== undefined) {
      const channelId = channelMessages.groups.channelId;

      if (method === "GET") {
        const listMode = channelId === CHANNEL ? (listModes.shift() ?? (hideHistory ? "forbid_403" : "ok")) : "ok";

        if (listMode === "forbid_403") {
          return Response.json({ message: "Missing Access", code: 50001 }, { status: 403 });
        }

        const afterParam = url.searchParams.get("after");
        const list = channelList(channelId).filter(item => !patchMissing.has(item.id));

        const filtered = afterParam !== null && /^\d+$/u.test(afterParam)
          ? list.filter(item => BigInt(item.id) > BigInt(afterParam))
          : list;

        return Response.json([...filtered].reverse());
      }

      if (method === "POST") {
        if (channelId === CHANNEL) {
          postCount += 1;
          const mode = postModes.shift() ?? "ok";

          if (mode === "refuse_403") {
            return Response.json({ message: "Missing Permissions", code: 50013 }, { status: 403 });
          }

          if (mode === "fail_503") {
            return Response.json({ message: "Service Unavailable" }, { status: 503 });
          }

          if (mode === "hold_ok" || mode === "hold_lost") {
            await holdGate.enter();
          }

          const rawBody = init?.body === undefined || init.body === null ? "{}" : String(init.body);

          const parsed = Schema.decodeUnknownSync(
            Schema.Struct({
              content: Schema.optionalKey(Schema.String),
              embeds: Schema.optionalKey(Schema.Array(Schema.Unknown)),
              nonce: Schema.optionalKey(Schema.String),
            }),
          )(JSON.parse(rawBody));

          const dedupeKey = parsed.nonce === undefined ? null : `${channelId}:${parsed.nonce}`;
          let stored = dedupeKey === null ? undefined : messagesByNonce.get(dedupeKey);

          if (stored === undefined) {
            const id = String(nextMessageId);
            nextMessageId += 1n;

            stored = {
              id,
              channel_id: channelId,
              author: { id: BOT_ID },
              content: parsed.content ?? "",
              embeds: parsed.embeds,
            };

            channelList(channelId).push(stored);

            if (dedupeKey !== null) messagesByNonce.set(dedupeKey, stored);
          }

          if (mode === "lost_503" || mode === "hold_lost") {
            return Response.json({ message: "Gateway Timeout" }, { status: 503 });
          }

          return Response.json({ id: stored.id, channel_id: channelId });
        }

        const id = String(nextMessageId);
        nextMessageId += 1n;
        channelList(channelId).push({ id, channel_id: channelId, author: { id: BOT_ID }, content: "" });

        return Response.json({ id, channel_id: channelId });
      }
    }

    return Response.json({});
  };

  globalThis.fetch = mockFetch;

  const env: Env = {
    ...workerEnv(d1),
    DISCORD_APPLICATION_ID: BOT_ID,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_MENTION_HOOK_SECRET: SECRET,
    DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: OFFICERS_CHANNEL,
    AGENT_RUN_TOKEN_SECRET: SECRET,
    AGENT_EVAL_SECRET: SECRET,
    RELEASE_ID: "d".repeat(40),
    FORM_SECRET: SECRET,
    JOBS: { async send() {} },
    AI: { async run() { throw new Error("Fixture must not call AI"); } },
  };

  const storage = {
    sql,
    setAlarm: async (at: number) => {
      alarm = at;
      alarmWriteCount += 1;
    },
    getAlarm: async () => alarm,
    deleteAlarm: async () => { alarm = null; },
  };

  const object: InstanceType<typeof EventObject> =
    Reflect.construct(EventObject, [{ storage, waitUntil(work: Promise<void>) { pending.push(work); } }, env]);


  return {
    sql,
    store,
    object,
    holdGate,
    patchMissing,
    getAlarm: () => alarm,
    getAlarmWriteCount: () => alarmWriteCount,
    getPostCount: () => postCount,
    getPatchCount: () => patchCount,
    pushPostModes: (...modes: readonly ("ok" | "refuse_403" | "fail_503" | "lost_503" | "hold_ok" | "hold_lost")[]) => {
      postModes.push(...modes);
    },
    pushListModes: (...modes: readonly ("ok" | "forbid_403")[]) => {
      listModes.push(...modes);
    },
    channelMessages: (channelId: string) => channelList(channelId),
  };
}

function futureEventInput(overrides?: {
  readonly kind?: "general" | "dungeon" | undefined;
  readonly status?: "draft" | "published" | undefined;
  readonly publishAt?: string | null | undefined;
}) {
  const nowMs = Date.now();
  const kind = overrides?.kind ?? "general";

  return decodeEventInput({
    kind,
    title: "Synthetic Event",
    description: "Synthetic",
    startsAt: new Date(nowMs + 2 * 86_400_000).toISOString(),
    endsAt: new Date(nowMs + 2 * 86_400_000 + 7_200_000).toISOString(),
    timeZone: "America/Chicago",
    channelId: CHANNEL,
    status: overrides?.status ?? "published",
    publishAt: overrides?.publishAt ?? null,
    capacity: kind === "dungeon" ? 5 : null,
    createThread: kind === "dungeon",
    reminderMinutes: kind === "dungeon" ? [30] : [],
    options: kind === "dungeon"
      ? [
        { id: "tank", label: "Tank", capacity: 1 },
        { id: "healer", label: "Healer", capacity: 1 },
        { id: "dps", label: "DPS", capacity: 3 },
      ]
      : [{ id: "yes", label: "Yes", capacity: null }],
  });
}

describe("event-delivery lifecycle module", () => {
  it("keeps static tables aligned with xstate/fsm machine.transition and step helpers across all three machines", () => {
    const statusMachineCheck = createFSM({ initial: "draft", states: eventStatusStates });

    for (const state of EVENT_STATUS_STATES) {
      for (const type of EVENT_STATUS_EVENTS) {
        const expected = next(eventStatusStates, state, type);
        const stepped = stepEventStatus(state, { type });
        const [after, effects] = statusMachineCheck.transition({ ...eventStatusMachine.initialState, value: state }, { type });

        assert.deepEqual(effects, []);
        assert.equal(stepped, expected, `eventStatus ${state} + ${type}`);
        assert.equal(after.value, expected ?? state, `eventStatus fsm ${state} + ${type}`);
        assert.equal(expected !== null, sourcesOf<EventStatusState>(eventStatusStates, type).includes(state));
      }
    }

    assert.equal(sourcesOf<EventStatusState>(eventStatusStates, "publish").includes("cancelled"), false);
    assert.deepEqual(sourcesOf<EventStatusState>(eventStatusStates, "finishRemoval"), ["removing"]);

    for (const type of EVENT_STATUS_EVENTS) {
      assert.equal(stepEventStatus("removed", { type }), null, `removed must refuse ${type}`);
    }

    const cardMachineCheck = createFSM({ initial: "none", states: cardStates });

    for (const state of CARD_STATES) {
      for (const type of CARD_EVENTS) {
        const expected = next(cardStates, state, type);
        const stepped = stepCard(state, { type });
        const [after, effects] = cardMachineCheck.transition({ ...cardMachine.initialState, value: state }, { type });

        assert.deepEqual(effects, []);
        assert.equal(stepped, expected, `card ${state} + ${type}`);
        assert.equal(after.value, expected ?? state, `card fsm ${state} + ${type}`);
        assert.equal(expected !== null, sourcesOf<CardState>(cardStates, type).includes(state));
      }
    }

    assert.equal(stepCard("posted", { type: "attemptStarted" }), null);
    assert.equal(stepCard("unconfirmed", { type: "attemptStarted" }), null);
    assert.equal(stepCard("unconfirmed", { type: "staleFound" }), null);

    const runMachineCheck = createFSM({ initial: "idle", states: deliveryRunStates });

    for (const state of DELIVERY_RUN_STATES) {
      for (const type of DELIVERY_RUN_EVENTS) {
        const expected = next(deliveryRunStates, state, type);
        const stepped = stepDeliveryRun(state, { type });
        const [after, effects] = runMachineCheck.transition({ ...deliveryRunMachine.initialState, value: state }, { type });

        assert.deepEqual(effects, []);
        assert.equal(stepped, expected, `deliveryRun ${state} + ${type}`);
        assert.equal(after.value, expected ?? state, `deliveryRun fsm ${state} + ${type}`);
        assert.equal(expected !== null, sourcesOf<DeliveryRunState>(deliveryRunStates, type).includes(state));
      }
    }

    assert.equal(stepDeliveryRun("idle", { type: "wake" }), "running");
    assert.equal(stepDeliveryRun("idle", { type: "passDone" }), null);
    assert.equal(stepDeliveryRun("idle", { type: "passFailed" }), null);
    assert.equal(stepDeliveryRun("running", { type: "wake" }), "rerunQueued");
    assert.equal(stepDeliveryRun("running", { type: "passDone" }), "idle");
    assert.equal(stepDeliveryRun("running", { type: "passFailed" }), "idle");
    assert.equal(stepDeliveryRun("rerunQueued", { type: "wake" }), "rerunQueued");
    assert.equal(stepDeliveryRun("rerunQueued", { type: "passDone" }), "running");
    assert.equal(stepDeliveryRun("rerunQueued", { type: "passFailed" }), "idle");
  });

  it("validates schemas, deletion SQL derivation, and pure guards", () => {
    const decodeStatus = Schema.decodeUnknownSync(EventStatusState);
    const decodeSnapshot = Schema.decodeUnknownSync(EventSnapshotStatus);
    const decodeDeletion = Schema.decodeUnknownSync(EventDeletionState);
    const decodeCard = Schema.decodeUnknownSync(CardState);
    const decodeRun = Schema.decodeUnknownSync(DeliveryRunState);
    const decodeKeys = Schema.decodeUnknownSync(StoredCardKeys);

    assert.equal(decodeStatus("removing"), "removing");
    assert.equal(decodeSnapshot("published"), "published");
    assert.equal(decodeDeletion("pending"), "pending");
    assert.equal(decodeCard("lost"), "lost");
    assert.equal(decodeRun("rerunQueued"), "rerunQueued");
    assert.deepEqual(decodeKeys({ card: null, posted: "1", attempt: null, nonce: null, unconfirmed: null }), {
      card: null,
      posted: "1",
      attempt: null,
      nonce: null,
      unconfirmed: null,
    });

    assert.throws(() => decodeStatus("unknown"));
    assert.throws(() => decodeDeletion("deleted"));
    assert.throws(() => decodeCard("unknown"));
    assert.throws(() => decodeRun("stopped"));

    assert.equal(eventStatusOf("draft", null), "draft");
    assert.equal(eventStatusOf("published", null), "published");
    assert.equal(eventStatusOf("cancelled", "pending"), "removing");
    assert.equal(eventStatusOf(null, "complete"), "removed");
    assert.equal(eventStatusOf(null, null), null);

    assert.equal(deletionStateOf("removing"), "pending");
    assert.equal(deletionStateOf("removed"), "complete");
    assert.equal(deletionStateOf("cancelled"), null);
    assert.equal(deletionSqlValue("beginRemoval"), "'pending'");
    assert.equal(deletionSqlValue("finishRemoval"), "'complete'");

    assert.equal(canTransitionEventStatus("draft", "published", 2000, 1000), true);
    assert.equal(canTransitionEventStatus("draft", "published", 1000, 1000), false);
    assert.equal(canTransitionEventStatus("cancelled", "published", 2000, 1000), false);
    assert.equal(canTransitionEventStatus("removing", "cancelled", 2000, 1000), false);

    assert.equal(canExpireUnconfirmedEvent("published", 1000, 999), false);
    assert.equal(canExpireUnconfirmedEvent("published", 1000, 1000), true);
    assert.equal(canExpireUnconfirmedEvent("published", 1000, 999999), true);
    assert.equal(canExpireUnconfirmedEvent("draft", 1000, 2000), false);
    assert.equal(canExpireUnconfirmedEvent("cancelled", 1000, 2000), false);
    assert.equal(canExpireUnconfirmedEvent("removing", 1000, 2000), false);
    assert.equal(canExpireUnconfirmedEvent("removed", 1000, 2000), false);
    assert.equal(canExpireUnconfirmedEvent("published", Number.NaN, 2000), false);

    assert.equal(canBeginEventRemoval("cancelled", "dungeon", "cancelled"), true);
    assert.equal(canBeginEventRemoval("removing", "dungeon", "cancelled"), true);
    assert.equal(canBeginEventRemoval("cancelled", "general", "cancelled"), false);
    assert.equal(canBeginEventRemoval("published", "dungeon", "published"), false);
    assert.equal(canBeginEventRemoval("removed", "dungeon", "cancelled"), false);

    assert.equal(parsePositiveCardNumber(null), null);
    assert.equal(parsePositiveCardNumber("0"), null);
    assert.equal(parsePositiveCardNumber("-5"), null);
    assert.equal(parsePositiveCardNumber("abc"), null);
    assert.equal(parsePositiveCardNumber("42"), 42);
  });

  it("decodes all 16 stored card-key bit combinations consistently with base code precedence", () => {
    const expected: readonly (readonly [boolean, boolean, boolean, boolean, CardState])[] = [
      [false, false, false, false, "none"],
      [false, false, false, true, "unconfirmed"],
      [false, false, true, false, "attempting"],
      [false, false, true, true, "attempting"],
      [false, true, false, false, "lost"],
      [false, true, false, true, "unconfirmed"],
      [false, true, true, false, "attempting"],
      [false, true, true, true, "attempting"],
      [true, false, false, false, "posted"],
      [true, false, false, true, "unconfirmed"],
      [true, false, true, false, "attempting"],
      [true, false, true, true, "attempting"],
      [true, true, false, false, "posted"],
      [true, true, false, true, "unconfirmed"],
      [true, true, true, false, "attempting"],
      [true, true, true, true, "attempting"],
    ];

    for (const [hasCard, hasPosted, hasAttempt, hasUnconfirmed, state] of expected) {
      for (const nonce of [null, "abc123"]) {
        const keys: StoredCardKeys = {
          card: hasCard ? `${CHANNEL}:1` : null,
          posted: hasPosted ? "1" : null,
          attempt: hasAttempt ? "1700000000000" : null,
          nonce,
          unconfirmed: hasUnconfirmed ? "2" : null,
        };

        assert.equal(cardStateOf(keys), state, JSON.stringify(keys));
        assert.equal(isCardPosted(keys), hasCard || hasPosted);
        assert.equal(cardAttemptStartedAt(keys), hasAttempt ? 1700000000000 : null);
        assert.equal(cardUnconfirmedVersion(keys), hasUnconfirmed ? 2 : null);
        assert.equal(isCardConfirmedPosted(keys), (hasCard || hasPosted) && !hasUnconfirmed);
        assert.equal(hasStaleCardAttempt(keys, false), hasAttempt);
        assert.equal(hasStaleCardAttempt(keys, true), hasAttempt || !hasUnconfirmed);
        assert.equal(
          canEditCardPublishAt(keys),
          hasCard || hasPosted ? "posted" : hasAttempt ? "attempting" : "allowed",
        );
      }
    }

    assert.equal(cardStateOf({ card: null, posted: null, attempt: "0", nonce: null, unconfirmed: "bad" }), "none");
  });

  it("computes cardWrites plans and refuses invalid transitions", () => {
    assert.deepEqual(cardWrites("none", "attempting", { now: 100, nonce: "n1" }), {
      set: { attempt: "100", nonce: "n1" },
      forget: [],
      clearPostAttempts: false,
    });
    assert.deepEqual(cardWrites("none", "attempting", { now: 100, nonce: "n2", existingNonce: "n1" }), {
      set: { attempt: "100" },
      forget: [],
      clearPostAttempts: false,
    });
    assert.deepEqual(cardWrites("attempting", "none"), {
      set: {},
      forget: ["attempt"],
      clearPostAttempts: false,
    });
    assert.deepEqual(cardWrites("unconfirmed", "none"), {
      set: {},
      forget: ["unconfirmed"],
      clearPostAttempts: true,
    });
    assert.deepEqual(cardWrites("attempting", "unconfirmed", { version: 3 }), {
      set: { unconfirmed: "3" },
      forget: ["attempt"],
      clearPostAttempts: false,
    });
    assert.throws(() => cardWrites("attempting", "unconfirmed"), RangeError);
    assert.deepEqual(cardWrites("attempting", "posted"), {
      set: { posted: "1" },
      forget: ["attempt", "nonce", "unconfirmed"],
      clearPostAttempts: true,
    });
    assert.deepEqual(cardWrites("posted", "lost"), {
      set: { posted: "1" },
      forget: ["card"],
      clearPostAttempts: false,
    });
    assert.equal(cardWrites("posted", "none"), null);
    assert.equal(cardWrites("none", "unconfirmed", { version: 1 }), null);
    assert.equal(cardWrites("unconfirmed", "lost"), null);
  });
});

describe("event-delivery differential checks against EventStore and EventObject", () => {
  it("matches eventStatusMachine across transition, beginRemoval, and finishRemoval", () => {
    const generalSql = sqliteEventSql();
    const generalStore = new EventStore(generalSql);
    const nowIso = new Date().toISOString();

    const draft = generalStore.create("aaaa1111bbbb2221", futureEventInput({ kind: "general", status: "draft" }), OFFICER_ID, nowIso);
    assert.ok("event" in draft);
    assert.equal(eventStatusOf(draft.event.status, generalStore.deletion()), "draft");
    assert.equal("error" in generalStore.beginRemoval(draft.event.version), true);

    const published = generalStore.transition("published", nowIso);
    assert.ok("event" in published);
    assert.equal(published.event.status, stepEventStatus("draft", { type: "publish" }));
    assert.equal(published.event.version, 2);

    const repeatedPublish = generalStore.transition("published", nowIso);
    assert.ok("event" in repeatedPublish);
    assert.equal(repeatedPublish.event.version, 2);

    const pastEnds = generalStore.transition("cancelled", new Date(Date.parse(published.event.endsAt) + 1_000).toISOString());
    assert.equal("error" in pastEnds && pastEnds.status === 409, true);

    const cancelledGeneral = generalStore.transition("cancelled", nowIso);
    assert.ok("event" in cancelledGeneral);
    assert.equal(cancelledGeneral.event.status, stepEventStatus("published", { type: "cancel" }));
    assert.equal(cancelledGeneral.event.version, 3);
    assert.equal("error" in generalStore.beginRemoval(cancelledGeneral.event.version), true);

    const reopenRefused = generalStore.transition("published", nowIso);
    assert.equal("error" in reopenRefused && reopenRefused.status === 409, true);

    const draftCancelSql = sqliteEventSql();
    const draftCancelStore = new EventStore(draftCancelSql);
    const createdDraft = draftCancelStore.create("aaaa1111bbbb2223", futureEventInput({ kind: "general", status: "draft" }), OFFICER_ID, nowIso);
    assert.ok("event" in createdDraft);
    const cancelledDraft = draftCancelStore.transition("cancelled", nowIso);
    assert.ok("event" in cancelledDraft);
    assert.equal(cancelledDraft.event.status, stepEventStatus("draft", { type: "cancel" }));

    const sql = sqliteEventSql();
    const store = new EventStore(sql);
    const id = "aaaa1111bbbb2222";
    const created = store.create(id, futureEventInput({ kind: "dungeon", status: "published" }), OFFICER_ID, nowIso);
    assert.ok("event" in created);
    assert.equal("error" in store.beginRemoval(created.event.version), true);

    const cancelled = store.transition("cancelled", nowIso);
    assert.ok("event" in cancelled);
    assert.equal(cancelled.event.status, stepEventStatus("published", { type: "cancel" }));

    assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
    const pendingRow = sql.exec<{ state: string }>("SELECT state FROM event_deletion WHERE id = 1").toArray()[0];
    assert.equal(`'${pendingRow?.state ?? ""}'`, deletionSqlValue("beginRemoval"));
    assert.equal(eventStatusOf(cancelled.event.status, store.deletion()), "removing");

    assert.deepEqual(store.beginRemoval(cancelled.event.version), { pending: true });
    assert.equal("error" in store.transition("cancelled", nowIso), true);

    store.finishRemoval();
    const completeRow = sql.exec<{ state: string }>("SELECT state FROM event_deletion WHERE id = 1").toArray()[0];
    assert.equal(`'${completeRow?.state ?? ""}'`, deletionSqlValue("finishRemoval"));
    assert.equal(eventStatusOf(null, store.deletion()), "removed");
    assert.deepEqual(store.beginRemoval(cancelled.event.version), { removed: true });
  });

  it("matches cardWrites across attemptStarted, refused, noAnswer, officerReposts, officerConfirmed, answered, recovered, and gone", async t => {
    const fx = createEventObjectFixture(t);
    const id = "cccc3333dddd4444";
    const nowIso = new Date().toISOString();

    await fx.object.create(id, futureEventInput(), OFFICER_ID, nowIso);
    assert.equal(cardStateOf(readStoredCardKeys(fx.sql, id)), "none");

    fx.pushPostModes("refuse_403");
    await assert.rejects(fx.object.wake());
    const afterRefused = readStoredCardKeys(fx.sql, id);
    assert.ok(afterRefused.nonce !== null);
    assert.equal(afterRefused.attempt, null);
    assert.equal(cardStateOf(afterRefused), "none");

    const simulatedAttempt = applyPlanToSnapshot(
      { card: null, posted: null, attempt: null, nonce: null, unconfirmed: null },
      cardWrites("none", "attempting", { now: 123, nonce: afterRefused.nonce }) ?? assert.fail("expected plan"),
    );

    const simulatedRefused = applyPlanToSnapshot(
      simulatedAttempt,
      cardWrites("attempting", "none") ?? assert.fail("expected plan"),
    );

    assert.deepEqual(afterRefused, simulatedRefused);

    fx.pushListModes("ok", "forbid_403");
    fx.pushPostModes("fail_503", "fail_503", "fail_503");
    await fx.object.wake();
    const afterNoAnswer = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(afterNoAnswer), "unconfirmed");

    const simulatedUnconfirmed = applyPlanToSnapshot(
      simulatedAttempt,
      cardWrites("attempting", "unconfirmed", { version: 1 }) ?? assert.fail("expected plan"),
    );

    assert.deepEqual(afterNoAnswer, simulatedUnconfirmed);

    fx.store.beginPostAttempt(cardKeyNames(id).card, CHANNEL, null);
    assert.equal(countCardPostAttempts(fx.sql, id), 1);
    const beforeClear = readStoredCardKeys(fx.sql, id);
    fx.store.applyCard(id, { type: "officerReposts" });
    const afterClear = readStoredCardKeys(fx.sql, id);
    const clearPlan = cardWrites("unconfirmed", "none") ?? assert.fail("expected plan");
    assert.deepEqual(afterClear, applyPlanToSnapshot(beforeClear, clearPlan));
    assert.equal(countCardPostAttempts(fx.sql, id), clearPlan.clearPostAttempts ? 0 : 1);

    fx.pushListModes("ok", "forbid_403");
    fx.pushPostModes("lost_503", "fail_503", "fail_503");
    await fx.object.wake();
    assert.equal(cardStateOf(readStoredCardKeys(fx.sql, id)), "unconfirmed");

    const beforeConfirm = readStoredCardKeys(fx.sql, id);
    const confirmed = await fx.object.confirmCard();
    assert.ok("event" in confirmed);
    const afterConfirm = readStoredCardKeys(fx.sql, id);
    const confirmedWithRef: StoredCardKeys = { ...beforeConfirm, card: afterConfirm.card };
    const confirmPlan = cardWrites("unconfirmed", "posted") ?? assert.fail("expected plan");
    assert.deepEqual(afterConfirm, applyPlanToSnapshot(confirmedWithRef, confirmPlan));
    assert.equal(cardStateOf(afterConfirm), "posted");
    assert.equal(countCardPostAttempts(fx.sql, id), 0);

    const beforeMove = readStoredCardKeys(fx.sql, id);
    fx.store.moveChannel(OFFICERS_CHANNEL, nowIso);
    const afterMove = readStoredCardKeys(fx.sql, id);
    const movePlan = cardWrites("posted", "lost") ?? assert.fail("expected plan");
    assert.deepEqual(afterMove, applyPlanToSnapshot(beforeMove, movePlan));
    assert.equal(cardStateOf(afterMove), "lost");

    const repostFx = createEventObjectFixture(t);
    const repostId = "cccc3333dddd4445";
    await repostFx.object.create(repostId, futureEventInput(), OFFICER_ID, nowIso);
    repostFx.pushListModes("ok", "forbid_403");
    repostFx.pushPostModes("fail_503", "fail_503", "fail_503");
    await repostFx.object.wake();
    assert.equal(cardStateOf(readStoredCardKeys(repostFx.sql, repostId)), "unconfirmed");
    const reposted = await repostFx.object.repostCard();
    assert.ok("event" in reposted);
    assert.equal(cardStateOf(readStoredCardKeys(repostFx.sql, repostId)), "posted");
    assert.equal(countCardPostAttempts(repostFx.sql, repostId), 0);
  });

  it("matches cardWrites during in-flight attempt guard, stale attempt recovery, and 404 gone repost", async t => {
    const fx = createEventObjectFixture(t, { postModes: ["hold_lost"] });
    const id = "eeee5555ffff6666";
    const nowIso = new Date().toISOString();

    await fx.object.create(id, futureEventInput(), OFFICER_ID, nowIso);
    const waking = fx.object.wake().catch(() => undefined);
    await fx.holdGate.started;

    const duringAttempt = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(duringAttempt), "attempting");
    assert.equal(canEditCardPublishAt(duringAttempt), "attempting");

    const blockedEdit = await fx.object.edit(
      futureEventInput({ publishAt: new Date(Date.now() + 3_600_000).toISOString() }),
      1,
      nowIso,
    );

    assert.equal("error" in blockedEdit && blockedEdit.error === "The event card is being posted. Try again in a moment.", true);

    fx.holdGate.release();
    await waking;

    const afterRecovered = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(afterRecovered), "posted");
    assert.equal(canEditCardPublishAt(afterRecovered), "posted");

    const blockedAfterPost = await fx.object.edit(
      futureEventInput({ publishAt: new Date(Date.now() + 3_600_000).toISOString() }),
      1,
      nowIso,
    );

    assert.equal("error" in blockedAfterPost && blockedAfterPost.error === "The post time cannot change after the event card was sent.", true);

    const cardMessageId = afterRecovered.card?.split(":")[1] ?? assert.fail("missing card ref");
    fx.patchMissing.add(cardMessageId);
    await fx.object.signup(MEMBER_ID, "Member", "yes", nowIso);
    fx.pushPostModes("refuse_403");
    await assert.rejects(fx.object.wake());

    const afterGoneRefused = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(afterGoneRefused), "lost");
    assert.equal(afterGoneRefused.posted, "1");
    assert.equal(afterGoneRefused.card, null);
    assert.equal(afterGoneRefused.attempt, null);

    await fx.object.wake();
    const afterReposted = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(afterReposted), "posted");
    assert.notEqual(afterReposted.card, afterRecovered.card);
  });

  it("matches staleFound settling when event_post_attempts exists without card-attempt", async t => {
    const fx = createEventObjectFixture(t, { hideHistory: true });
    const id = "777788889999aaaa";
    const nowIso = new Date().toISOString();

    await fx.object.create(id, futureEventInput(), OFFICER_ID, nowIso);
    fx.store.beginPostAttempt(cardKeyNames(id).card, CHANNEL, null);

    const beforeKeys = readStoredCardKeys(fx.sql, id);
    assert.equal(cardStateOf(beforeKeys), "none");
    assert.equal(hasStaleCardAttempt(beforeKeys, true), true);
    assert.equal(stepCard(cardStateOf(beforeKeys), { type: "staleFound" }), "attempting");

    await fx.object.wake();
    const afterKeys = readStoredCardKeys(fx.sql, id);

    const expected = applyPlanToSnapshot(
      beforeKeys,
      cardWrites("attempting", "unconfirmed", { version: 1 }) ?? assert.fail("expected plan"),
    );

    assert.deepEqual(afterKeys, expected);
    assert.equal(cardStateOf(afterKeys), "unconfirmed");

    const legacyMissedFx = createEventObjectFixture(t);
    const legacyMissedId = "777788889999aaab";
    const legacyMissedKey = cardKeyNames(legacyMissedId).card;

    await legacyMissedFx.object.create(legacyMissedId, futureEventInput(), OFFICER_ID, nowIso);
    legacyMissedFx.sql.exec(
      "INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin) VALUES (?, '*', NULL, NULL, NULL, 'legacy')",
      legacyMissedKey,
    );

    const legacyMissedBefore = readStoredCardKeys(legacyMissedFx.sql, legacyMissedId);
    assert.equal(cardStateOf(legacyMissedBefore), "none");
    assert.equal(legacyMissedFx.store.postAttempt(legacyMissedKey, CHANNEL)?.origin, "legacy");
    assert.equal(hasStaleCardAttempt(legacyMissedBefore, true), true);

    await legacyMissedFx.object.wake();
    const legacyMissedAfter = readStoredCardKeys(legacyMissedFx.sql, legacyMissedId);

    const legacyMissedExpected = applyPlanToSnapshot(
      legacyMissedBefore,
      cardWrites("attempting", "unconfirmed", { version: 1 }) ?? assert.fail("expected plan"),
    );

    assert.deepEqual(legacyMissedAfter, legacyMissedExpected);
    assert.equal(cardStateOf(legacyMissedAfter), "unconfirmed");
    assert.equal(legacyMissedFx.getPostCount(), 0);

    const legacyFoundFx = createEventObjectFixture(t);
    const legacyFoundId = "777788889999aaac";
    const legacyFoundKey = cardKeyNames(legacyFoundId).card;
    const legacyMessageId = "740000000000000777";

    await legacyFoundFx.object.create(legacyFoundId, futureEventInput(), OFFICER_ID, nowIso);
    legacyFoundFx.sql.exec(
      "INSERT INTO event_post_attempts (job_key, channel_id, head_before_post, scan_after, scan_match_id, origin) VALUES (?, '*', NULL, NULL, NULL, 'legacy')",
      legacyFoundKey,
    );
    legacyFoundFx.channelMessages(CHANNEL).push({
      id: legacyMessageId,
      channel_id: CHANNEL,
      author: { id: BOT_ID },
      content: "",
      embeds: [{ footer: { text: `${DISCORD_POST_MARKER_PREFIX}${legacyFoundKey}` } }],
    });

    const legacyFoundBefore = readStoredCardKeys(legacyFoundFx.sql, legacyFoundId);
    assert.equal(cardStateOf(legacyFoundBefore), "none");
    assert.equal(legacyFoundFx.store.postAttempt(legacyFoundKey, CHANNEL)?.origin, "legacy");
    assert.equal(countCardPostAttempts(legacyFoundFx.sql, legacyFoundId), 1);

    await legacyFoundFx.object.wake();
    const legacyFoundAfter = readStoredCardKeys(legacyFoundFx.sql, legacyFoundId);

    const legacyFoundExpected = applyPlanToSnapshot(
      { ...legacyFoundBefore, card: `${CHANNEL}:${legacyMessageId}` },
      cardWrites("attempting", "posted") ?? assert.fail("expected plan"),
    );

    assert.deepEqual(legacyFoundAfter, legacyFoundExpected);
    assert.equal(cardStateOf(legacyFoundAfter), "posted");
    assert.equal(countCardPostAttempts(legacyFoundFx.sql, legacyFoundId), 0);
    assert.equal(legacyFoundFx.getPostCount(), 0);
    assert.equal(legacyFoundFx.getPatchCount(), 1);
  });

  it("a wake during a pass starts one more pass", async t => {
    const fx = createEventObjectFixture(t, { postModes: ["hold_ok"] });
    const id = "1122334455667788";
    const nowIso = new Date().toISOString();

    await fx.object.create(id, futureEventInput(), OFFICER_ID, nowIso);

    const first = fx.object.wake();
    await fx.holdGate.started;

    const signedUp = await fx.object.signup(MEMBER_ID, "Member", "yes", nowIso);
    assert.ok("event" in signedUp);
    assert.equal(signedUp.event.version, 2);

    const second = fx.object.wake();
    const third = fx.object.wake();

    fx.holdGate.release();
    await Promise.all([first, second, third]);

    const saved = await fx.object.read();
    assert.equal(saved?.version, 2);
    assert.equal(saved?.deliveryStatus, "posted");
    assert.equal(fx.getPostCount(), 1);
    assert.equal(fx.getPatchCount(), 2);
  });

  it("returns deliveryRun to idle after a failed pass and arms the 60 second retry alarm", async t => {
    const fx = createEventObjectFixture(t, { postModes: ["refuse_403", "ok"] });
    const id = "8877665544332211";
    const nowIso = new Date().toISOString();

    await fx.object.create(id, futureEventInput(), OFFICER_ID, nowIso);
    const beforeFail = Date.now();
    await assert.rejects(fx.object.wake());

    const retryAlarm = fx.getAlarm();
    assert.ok(retryAlarm !== null && retryAlarm >= beforeFail + 59_000 && retryAlarm <= Date.now() + 61_000);

    const alarmWritesBeforeRecovery = fx.getAlarmWriteCount();
    await fx.object.wake();
    const saved = await fx.object.read();
    assert.equal(saved?.cardPosted, true);
    assert.equal(saved?.deliveryStatus, "posted");
    assert.equal(fx.getPostCount(), 2);
    assert.equal(fx.getPatchCount(), 1);
    assert.equal(fx.getAlarmWriteCount() - alarmWritesBeforeRecovery, 1);
  });

  it("enforces cardMachine transitions and nonce reuse directly through EventStore.applyCard", () => {
    const sql = sqliteEventSql();
    const store = new EventStore(sql);
    const id = "9900aabbccddeeff";

    const started = store.applyCard(id, { type: "attemptStarted", now: 1_000 });
    assert.ok(started !== null && started.state === "attempting" && started.nonce !== null);
    assert.equal(store.cardAttempt(id), 1_000);

    const refused = store.applyCard(id, { type: "refused" });
    assert.deepEqual(refused, { state: "none", nonce: started.nonce });
    assert.equal(store.cardAttempt(id), null);

    const retried = store.applyCard(id, { type: "attemptStarted", now: 2_000 });
    assert.deepEqual(retried, { state: "attempting", nonce: started.nonce });
    assert.equal(store.cardAttempt(id), 2_000);

    const unconfirmed = store.applyCard(id, { type: "noAnswer", version: 4 });
    assert.deepEqual(unconfirmed, { state: "unconfirmed", nonce: started.nonce });
    assert.equal(store.cardUnconfirmed(id), 4);
    assert.equal(store.applyCard(id, { type: "attemptStarted", now: 3_000 }), null);

    const repost = store.applyCard(id, { type: "officerReposts" });
    assert.deepEqual(repost, { state: "none", nonce: started.nonce });
    assert.equal(store.cardUnconfirmed(id), null);

    const startedAgain = store.applyCard(id, { type: "attemptStarted", now: 4_000 });
    assert.deepEqual(startedAgain, { state: "attempting", nonce: started.nonce });
    store.savePostRef(cardKeyNames(id).card, `${CHANNEL}:9001`);
    const answered = store.applyCard(id, { type: "answered" });
    assert.deepEqual(answered, { state: "posted", nonce: started.nonce });
    assert.equal(cardStateOf(store.cardKeys(id)), "posted");
    assert.equal(store.applyCard(id, { type: "attemptStarted", now: 5_000 }), null);

    const gone = store.applyCard(id, { type: "gone" });
    assert.deepEqual(gone, { state: "lost", nonce: null });
    assert.equal(cardStateOf(store.cardKeys(id)), "lost");
    assert.equal(store.cardPosted(id), true);
  });
});
