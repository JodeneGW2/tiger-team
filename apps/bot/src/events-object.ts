import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { looseStruct } from "@tiger/core/schema";
import { toError } from "@tiger/core/error";
import { createDiscordGlobalLimit, DISCORD_POST_MARKER_PREFIX, discordMessagesPath, hasPostMarker, isDefiniteRefusalStatus, officersChannel, postOnce, PostOnceError, recoverPostOnce, withDiscordGlobalLimit, type DiscordFetch, type DiscordMessagePayload, type DiscordMessageTransport, type PostOnceLedger } from "@tiger/core/discord";
import {
  canEditCardPublishAt,
  cardAttemptStartedAt,
  cardKeyNames,
  cardStateOf,
  cardUnconfirmedVersion,
  deliveryRunMachine,
  hasStaleCardAttempt,
  isCardConfirmedPosted,
  isCardPosted,
  stepCard,
  stepDeliveryRun,
  type DeliveryRunState,
} from "@tiger/core/lifecycle/event-delivery";
import { AdminHttpError, adminDiscord } from "./discord-admin-http.ts";
import { adminRead, decoded, discordFailed, failOnThrow } from "./discord-calls.ts";
import { createHistoryReadabilityVerifier, isHistoryAccessStatus } from "./discord-rest.ts";
import { CARD_TEMPLATE_VERSION, discordTime, eventCard, eventZoneTime, newRunAlert, quietCard } from "./events-card.ts";
import { sha256Hex } from "@tiger/core/crypto";
import { attendeeDetails, ClassEmojiCache, createClassEmojiCache, readCardCharacters, withCharacterNames } from "./events-card-icons.ts";
import { signCommandId } from "./command-context.ts";
import { EventStore, INVALID_EDIT_OPERATION_ERROR, peekClearedPublishEdit, peekEventCreate, peekEventEdit, type EventEditCallOptions, type EventEditChange, type EventEditOperation, type EventSql } from "./events-store.ts";
import { INVALID_SIGNUP_CHARACTER_ERROR, INVALID_SIGNUP_OPERATION_ERROR, isValidSignupCharacter, SIGNUP_OPERATION_NOT_FOUND_ERROR, type EventSignupChange, type SignupCallOptions, type SignupOperation } from "./events-signup-owner.ts";
import type { DischargedWithdrawalOutcome } from "@tiger/core/lifecycle/signup-obligation";
import { drainPendingSignupCharacters, drainPendingSignupObligations } from "./events-signup-projection.ts";
import { eventAwaitsRoster, eventSignupOpen, rosterPostTime, type EventInput, type GuildEvent, type EventChange, type EventRemoval, raidEventRole } from "./events-domain.ts";
import { eventRoles, loadEventActor, type EventAccessEnv } from "./events-access.ts";
import { raidMemberDecisions, supersededRaidAnswer, syncRaidRecord, UNCONFIRMED_ROSTER_CANCEL_REASON, type RaidAnswer, type RaidMemberDecision, type RaidSyncHooks } from "./events-raid-record.ts";
import { awayNames, confirmedProposalId, confirmedSeats, type SeatedAnswer } from "./events-roster.ts";
import { applySeats, seatDefaults, seededRaid, type SeatHost } from "./events-seat-defaults.ts";
import { confirmEventRepeatOccurrence, type EventRepeatWriter } from "./events-repeat.ts";
import { deferLootBoardRefresh } from "./loot-board-refresh.ts";
import type { LootBoardEnv, LootBoardStores } from "./loot-board.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { D1Failed, enterStores, type EntryRun, type WaitUntilContext } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";
import { EventCalendarStore } from "./stores/event-calendar-store.ts";
import { EventIndexStore } from "./stores/event-index-store.ts";
import { EventProjectionStore } from "./stores/event-projection-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";
import { EventRepeatStore } from "./stores/event-repeat-store.ts";
import { EventRosterStore } from "./stores/event-roster-store.ts";
import { EventSeriesStore } from "./stores/event-series-store.ts";
import { LegendaryActionsStore } from "./stores/legendary-actions-store.ts";
import { LegendaryPositionsStore } from "./stores/legendary-positions-store.ts";
import { LootBoardStore } from "./stores/loot-board-store.ts";
import { QuartermasterStore } from "./stores/quartermaster-store.ts";
import { SettingsStore } from "./stores/settings-store.ts";

type EventObjectStores =
  | EventAccessStore
  | EventCalendarStore
  | EventIndexStore
  | EventProjectionStore
  | EventRaidStore
  | EventRepeatStore
  | EventRosterStore
  | EventSeriesStore
  | ClassEmojiCache
  | LootBoardStores;

type EventObjectRun = EntryRun<EventObjectStores>;

const eventObjectLayer = (db: D1Database, classEmojiCache: ReturnType<typeof createClassEmojiCache>): Layer.Layer<EventObjectStores> =>
  Layer.mergeAll(
    EventAccessStore.layer(db),
    EventCalendarStore.layer(db),
    EventIndexStore.layer(db),
    EventProjectionStore.layer(db),
    EventRaidStore.layer(db),
    EventRepeatStore.layer(db),
    EventRosterStore.layer(db),
    EventSeriesStore.layer(db),
    Layer.succeed(ClassEmojiCache, classEmojiCache),
    LegendaryActionsStore.layer(db),
    LegendaryPositionsStore.layer(db),
    LootBoardStore.layer(db),
    QuartermasterStore.layer(db),
    SettingsStore.layer(db),
  );

function dueTimestamp(now: string): number {
  const parsed = Date.parse(now);
  const wall = Date.now();

  return Number.isFinite(parsed) ? Math.min(wall, parsed) : wall;
}

export interface MoveCardExpectation {
  readonly eventId: string;
  readonly channelId: string;
  readonly optional: boolean;
}

export interface EventObjectStub {
  create(id: string, input: EventInput, creatorId: string, now: string, seriesId?: string, quiet?: boolean, repeat?: EventRepeatWriter): Promise<EventChange>;
  peekCreate?(id: string, input: EventInput, creatorId: string, seriesId?: string): Promise<EventChange | null>;
  peekClearedPublishEdit?(eventId: string, input: EventInput, expectedVersion: number): Promise<boolean>;
  peekEditOperation?(eventId: string, operation: EventEditOperation): Promise<EventEditChange | null>;
  read(forRemoval?: boolean): Promise<GuildEvent | null>;
  effectiveAttendance?(): Promise<GuildEvent | null>;
  remove?(expectedVersion: number): Promise<EventRemoval>;
  signup(memberId: string, displayName: string, optionId: string | null, now: string, roles?: readonly string[], reason?: "departure", options?: SignupCallOptions): Promise<EventSignupChange>;
  edit(input: EventInput, version: number, now: string, options?: EventEditCallOptions): Promise<EventEditChange>;
  transition(status: "published" | "cancelled", now: string, expectedVersion?: number): Promise<EventChange>;
  repostCard?(): Promise<EventChange>;
  moveCard?(channelId: string, now: string, expected?: MoveCardExpectation): Promise<EventChange>;
  confirmCard?(): Promise<EventChange>;
  wake(): Promise<void>;
  reconcileRole?(eventId: string, memberId: string, roleId: string): Promise<void>;
}

export interface EventNamespace { getByName(name: string): EventObjectStub }

const messageSchema = Schema.Struct({
  id: Schema.String,
  channel_id: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  author: Schema.optional(Schema.Struct({ id: Schema.String })),
  embeds: Schema.optional(Schema.Array(looseStruct({ footer: Schema.optional(Schema.Struct({ text: Schema.String })) }))),
});

type DiscordMessageRecord = typeof messageSchema.Type;

const decodeMessage = Schema.decodeUnknownSync(messageSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(messageSchema));

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeIdRecord = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const decodeRecoveredThread = Schema.decodeUnknownSync(Schema.Struct({
  id: Schema.String,
  guild_id: Schema.String,
  parent_id: Schema.String,
  type: Schema.Literals([10, 11]),
}));

const decodeMemberRoles = Schema.decodeUnknownSync(Schema.Struct({ roles: Schema.Array(Schema.String) }));

const decodeGuildRoles = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  permissions: Schema.String,
  managed: Schema.Boolean,
})));

const decodeMessageThread = Schema.decodeUnknownSync(Schema.Struct({ thread: Schema.optional(Schema.Struct({ id: Schema.String })) }));

function refusedByDiscord(error: AdminHttpError): boolean {
  return error.status >= 400 && error.status < 500 && error.status !== 408;
}

const CARD_TRIES = 3;

const ROSTER_WAIT_MS = 30 * 60_000;

class CardUnconfirmedError extends Error {}

const RATE_LIMIT_FALLBACK_MS = 60_000;

const INELIGIBLE_CARD_MOVE_ERROR = "Only the card of a published official raid with a confirmed card moves.";

const STALE_CARD_MOVE_ERROR = "This event changed before its card moved.";

function indexRow(event: GuildEvent, workDueAt: number) {
  const { id, channelId, startsAt, status, createdAt, endsAt, publishAt, version } = event;

  return { id, channelId, startsAt, status, createdAt, endsAt, publishAt, version, workDueAt };
}

function canMoveRaidCard(event: GuildEvent): boolean {
  return event.kind === "raid" && !event.unofficial && event.status === "published" && event.cardUnconfirmed !== true;
}

type EventObjectEnv = EventAccessEnv & LootBoardEnv & { readonly DB: D1Database; readonly EVENT_OBJECT?: EventNamespace; readonly DISCORD_OFFICERS_CHANNEL_ID?: string };

export class EventObject extends DurableObject<EventObjectEnv> {
  private readonly classEmojiCache = createClassEmojiCache();
  private readonly sql: EventSql;
  private initializedStore: EventStore | undefined;
  private delivery: Promise<void> | undefined;
  private deliveryRun: DeliveryRunState = deliveryRunMachine.initialState.value;
  private indexWork: Promise<unknown> = Promise.resolve();
  private roleDelivery: Promise<void> = Promise.resolve();
  private readonly obligationWaiters = new Map<number, DischargedWithdrawalOutcome | null>();
  private botId: string | undefined;
  private effects = 0;
  private readonly http = (...args: Parameters<typeof fetch>): ReturnType<typeof fetch> => {
    this.effects++;

    return fetch(...args);
  };

  constructor(ctx: ConstructorParameters<typeof DurableObject<EventObjectEnv>>[0], env: EventObjectEnv) {
    super(ctx, env);

    const exec: EventSql["exec"] = (query, ...bindings) => {
      if (!query.startsWith("SELECT")) this.effects++;

      return ctx.storage.sql.exec(query, ...bindings);
    };

    this.sql = "transactionSync" in ctx.storage
      ? { exec, transactionSync: closure => ctx.storage.transactionSync(closure) }
      : { exec };
  }

  private get store(): EventStore {
    if (this.initializedStore === undefined) {
      const effects = this.effects;

      try {
        this.initializedStore = new EventStore(this.sql);
      } finally {
        this.effects = effects;
      }
    }

    return this.initializedStore;
  }

  private async arm(): Promise<void> {
    if (this.store.deletion() !== null) return;
    await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  private serial<Result>(task: () => Promise<Result>): Promise<Result> {
    const work = this.indexWork.catch(() => undefined).then(task);

    this.indexWork = work;

    return work;
  }

  private hasPendingSignupWork(): boolean {
    return this.store.hasPendingSignupObligations() || this.store.hasPendingSignupCharacters();
  }

  private withCallStores<A>(run: (stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext) => Promise<A>): Promise<A> {
    const http = withDiscordGlobalLimit(this.http, createDiscordGlobalLimit());

    return enterStores(() => eventObjectLayer(this.env.DB, this.classEmojiCache), this.ctx, (stores, scoped) => run(stores, http, scoped));
  }

  private async drainObligationsLocked(stores: EventObjectRun): Promise<void> {
    if (!this.store.hasPendingSignupObligations()) return;

    await stores(drainPendingSignupObligations(this.store, (decisionSeq, outcome) => {
      if (this.obligationWaiters.has(decisionSeq)) this.obligationWaiters.set(decisionSeq, outcome);
    }));
  }

  private async drainCharactersLocked(synced: GuildEvent, stores: EventObjectRun): Promise<void> {
    if (!this.store.hasPendingSignupCharacters()) return;

    await stores(drainPendingSignupCharacters(this.store, {
      syncedVersion: synced.version,
      shouldAbort: () => this.store.deletion() !== null,
      isEventClosed: () => {
        const current = this.store.read();

        return current !== null && (current.status === "cancelled" || current.unofficial);
      },
    }));
  }

  private drainSignupObligations(stores: EventObjectRun): Promise<void> {
    return this.serial(() => this.drainObligationsLocked(stores));
  }

  private syncHooks(synced: GuildEvent): RaidSyncHooks {
    return {
      decisionSeq: id => this.store.memberDecisionSeq(id),
      chose: id => this.store.postRef(`chose:${id}`),
      withdrawnAt: id => {
        const choice = this.store.postRef(`chose:${id}`);

        return choice?.startsWith("out:") ? choice.slice(4) : null;
      },
      automaticDroppedAt: id => {
        const ref = this.store.postRef(`auto:${id}`);

        if (ref === null) return null;

        return ref.startsWith("dropped:") ? ref.slice("dropped:".length) : synced.updatedAt;
      },
      onAutomaticCleared: (id, state) => {
        this.store.forgetPostRef(`auto:${id}`);

        if (state !== null && this.store.postRef(`chose:${id}`) === null) {
          this.store.setPostRef(`auto-restore:${id}`, state);
        }
      },
      cancelReason: this.store.postRef("cancel-reason") ?? undefined,
    };
  }

  private async syncCurrentRaidRecord(fallback: GuildEvent, automatic: (id: string) => boolean, stores: EventObjectRun): Promise<GuildEvent> {
    let synced = await this.seeded(this.store.read() ?? fallback, stores);

    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.store.deletion() !== null) return synced;

      if (await stores(syncRaidRecord(synced, new Date().toISOString(), automatic, this.syncHooks(synced)))) return synced;
      const latest = this.store.read();

      if (latest === null || latest.version <= synced.version) return synced;
      synced = await this.seeded(latest, stores);
    }

    return synced;
  }

  private index(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext, { refreshLoot = false } = {}): Promise<void> {
    return this.serial(async () => {
      if (this.store.deletion() !== null) return;

      await stores(Effect.flatMap(EventIndexStore, store => store.upsertIndex(indexRow(event, Date.now()))));

      await this.drainObligationsLocked(stores);
      const automatic = (id: string) => this.store.postRef(`auto:${id}`) !== null;
      const current = this.store.read();

      if (current !== null) await this.reconcileRaidAnswers(current, current.version, new Date().toISOString(), stores);
      let synced = await this.syncCurrentRaidRecord(event, automatic, stores);

      if (await stores(seatDefaults(this.seatHost()))) {
        synced = await this.syncCurrentRaidRecord(event, automatic, stores);
      }

      await this.drainCharactersLocked(synced, stores);

      if (refreshLoot && event.kind === "raid" && event.status !== "draft") await stores(deferLootBoardRefresh(this.env, withDiscordGlobalLimit(fetch, http.globalLimitUntil), context));
    });
  }

  private async reconcileRaidAnswers(event: GuildEvent, expectedVersion: number, now: string, stores: EventObjectRun): Promise<void> {
    let activeEvent = event;
    let activeVersion = expectedVersion;
    let activeNow = now;

    for (let attempt = 0; attempt < 4; attempt++) {
      if (this.store.deletion() !== null) return;

      if (attempt > 0) {
        const latest = this.store.read();

        if (latest === null) return;
        activeEvent = latest;
        activeVersion = latest.version;
        activeNow = new Date().toISOString();
      }

      if (activeEvent.kind !== "raid" || activeEvent.unofficial || activeEvent.status !== "published") return;

      if (Date.parse(activeNow) >= Date.parse(activeEvent.endsAt)) return;
      const seeded = await this.seeded(activeEvent, stores);

      if (this.store.deletion() !== null) return;
      const afterSeed = this.store.read();

      if (afterSeed === null) return;

      if (afterSeed.version !== activeVersion) continue;
      const attendeeIds = seeded.attendees.map(attendee => attendee.memberId);

      const decisions = attendeeIds.length > 0
        ? await stores(raidMemberDecisions(seeded.id, seeded.startsAt, attendeeIds, activeNow))
        : new Map<string, RaidMemberDecision>();

      if (this.store.deletion() !== null) return;
      const afterDecisions = this.store.read();

      if (afterDecisions === null) return;

      if (afterDecisions.version !== activeVersion) continue;
      const awaitsRoster = eventAwaitsRoster(seeded);
      let changed = false;

      for (const { memberId, joinedAt } of seeded.attendees) {
        const rawDecision = decisions.get(memberId);

        if (rawDecision === undefined) continue;
        const decision: RaidMemberDecision = awaitsRoster ? rawDecision : { ...rawDecision, rosterOmittedAt: null };

        const answer: RaidAnswer = {
          joinedAt,
          automatic: this.store.postRef(`auto:${memberId}`) !== null,
          memberSeq: this.store.memberDecisionSeq(memberId),
        };

        if (!supersededRaidAnswer(answer, decision)) continue;

        const omittedOnly = awaitsRoster
          && decision.rosterOmittedAt !== null
          && !supersededRaidAnswer(answer, { ...decision, rosterOmittedAt: null });

        if ("event" in this.store.signup(memberId, "", null, activeNow, [], "reconcile", { optional: seeded.optional })) {
          this.store.forgetPostRef(`chose:${memberId}`);

          if (omittedOnly) {
            this.store.savePostRef(`auto:${memberId}`, "1");
          } else {
            this.store.forgetPostRef(`auto:${memberId}`);
            this.store.forgetPostRef(`auto-restore:${memberId}`);
          }

          changed = true;
        }
      }

      const versionBeforeSeats = this.store.read()?.version;

      if (versionBeforeSeats === undefined) return;

      const seated = Date.parse(activeNow) < Date.parse(activeEvent.startsAt)
        ? await stores(applySeats(this.store, activeNow))
        : false;

      if (this.store.deletion() !== null) return;
      const afterSeats = this.store.read();

      if (afterSeats === null) return;

      if (seated) changed = true;

      if (!seated && afterSeats.version !== versionBeforeSeats) continue;

      if (changed) await this.arm();

      return;
    }
  }

  private async effectiveRaidAttendance(event: GuildEvent, stores: EventObjectRun): Promise<GuildEvent> {
    if (event.kind !== "raid" || event.unofficial) return event;
    const raid = await this.seeded(event, stores);
    const ownEvent = this.store.read()?.id === raid.id;

    if (eventAwaitsRoster(raid)) {
      const answers: SeatedAnswer[] = raid.attendees.map(attendee => ({
        memberId: attendee.memberId,
        joinedAt: attendee.joinedAt,
        explicit: ownEvent ? this.store.postRef(`auto:${attendee.memberId}`) === null : false,
        memberSeq: ownEvent ? this.store.memberDecisionSeq(attendee.memberId) : null,
      }));

      const seats = await stores(confirmedSeats(raid.id, raid.startsAt, answers));

      return {
        ...raid,
        attendees: seats.map((seat, index) => ({
          memberId: seat.member_id,
          displayName: seat.display_name,
          optionId: raidEventRole(seat.role),
          status: "confirmed",
          joinedAt: raid.updatedAt,
          sequence: index + 1,
        })),
      };
    }

    if (raid.status !== "published" || raid.attendees.length === 0) return raid;
    const now = new Date().toISOString();

    if (Date.parse(now) >= Date.parse(raid.endsAt)) return raid;
    const decisions = await stores(raidMemberDecisions(raid.id, raid.startsAt, raid.attendees.map(attendee => attendee.memberId), now));

    const attendees = raid.attendees.filter(attendee => {
      const rawDecision = decisions.get(attendee.memberId);

      if (rawDecision === undefined) return true;

      const answer: RaidAnswer = {
        joinedAt: attendee.joinedAt,
        automatic: ownEvent ? this.store.postRef(`auto:${attendee.memberId}`) !== null : true,
        memberSeq: ownEvent ? this.store.memberDecisionSeq(attendee.memberId) : null,
      };

      return !supersededRaidAnswer(answer, { ...rawDecision, rosterOmittedAt: null });
    });

    return attendees.length === raid.attendees.length ? raid : { ...raid, attendees };
  }

  private async settled(change: EventChange, stores: EventObjectRun): Promise<EventChange> {
    return "event" in change ? { event: this.withOrganizer(await this.seeded(this.store.read() ?? change.event, stores)) } : change;
  }

  private withOrganizer(event: GuildEvent): GuildEvent {
    return this.store.postRef("quiet-first-post") === null ? event : { ...event, organizerName: null };
  }

  private seeded(event: GuildEvent, stores: EventObjectRun): Promise<GuildEvent> {
    return stores(seededRaid(event));
  }

  private seatHost(): SeatHost {
    return { store: this.store, arm: Effect.promise(() => this.arm()) };
  }

  private async writeDue(at: number, stores: EventObjectRun): Promise<void> {
    const event = this.store.read();

    if (event === null) return;
    const updated = await stores(Effect.flatMap(EventIndexStore, store => store.updateWorkDue(at, event.id)));

    if (!updated && this.store.deletion() === null) {
      await stores(Effect.flatMap(EventIndexStore, store => store.insertIndexIgnore(indexRow(event, at))));
    }
  }

  private markDue(stores: EventObjectRun, at = Date.now()): Promise<void> {
    return this.serial(() => this.writeDue(at, stores)).catch(() => console.warn(JSON.stringify({ event: "event_delivery", outcome: "due_mark_failed" })));
  }

  private settle(startedAt: number, effects: number, stores: EventObjectRun, forceIdle = false): Promise<void> {
    return this.serial(async () => {
      const event = this.store.read();

      if (event === null) return;
      const idle = (forceIdle || this.effects === effects) && !this.hasPendingSignupWork() && this.store.deletion() !== "pending" && this.store.postRef("thread-members-resume") === null && !(event.status === "published" && startedAt < Date.parse(event.endsAt));

      await stores(Effect.flatMap(EventIndexStore, store => store.setWorkDue(idle ? null : Date.now(), event.id)));
    }).catch(() => console.warn(JSON.stringify({ event: "event_delivery", outcome: "due_clear_failed" })));
  }

  private discord<A>(stores: EventObjectRun, call: Effect.Effect<A, Error>): Promise<A> {
    return stores(call.pipe(discordFailed("events-object.discord")));
  }

  private async removeDiscordResource(path: string, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    try { await this.discord(stores, adminDiscord(this.env, http, path, "DELETE")); }
    catch (error) {
      if (!(error instanceof AdminHttpError) || error.status !== 404) throw error;
    }
  }

  async create(id: string, input: EventInput, creatorId: string, now: string, seriesId?: string, quiet = false, repeat?: EventRepeatWriter): Promise<EventChange> {
    if (repeat !== undefined && seriesId !== undefined) {
      return { error: "The repeating event writer identity is invalid.", status: 400 };
    }

    return this.withCallStores(async (stores, http, context) => {
      if (repeat !== undefined) {
        const parsedNowMs = Date.parse(now);

        const readNowMs = (): number => {
          const wallMs = Date.now();

          return Number.isFinite(parsedNowMs) ? Math.max(wallMs, parsedNowMs) : wallMs;
        };

        const authorized = await stores(confirmEventRepeatOccurrence({
          writer: repeat,
          eventId: id,
          creatorId,
          channelId: input.channelId,
          nowMs: readNowMs(),
          readNowMs,
        }));

        if (authorized.kind === "denied") {
          return { error: authorized.message, status: authorized.status };
        }

        if (authorized.kind === "unavailable") {
          const { cause } = authorized;

          if (cause instanceof Error) throw cause;

          if (cause.kind === "store") throw cause.error;

          throw cause.cause instanceof Error
            ? cause.cause
            : new Error("The repeating event lease could not be verified.");
        }
      }

      const event = this.store.create(id, input, creatorId, now, seriesId);

      if (quiet && !("error" in event)) this.store.setPostRef("quiet-first-post", "1");
      await this.arm();

      if (!("error" in event)) await this.index(event.event, stores, http, context, { refreshLoot: true });

      return this.settled(event, stores);
    });
  }

  private async peekedEvent(event: GuildEvent, quiet: boolean, stores: EventObjectRun): Promise<GuildEvent> {
    const seeded = await this.seeded(event, stores);

    return quiet ? { ...seeded, organizerName: null } : seeded;
  }

  async peekCreate(id: string, input: EventInput, creatorId: string, seriesId?: string): Promise<EventChange | null> {
    const existing = peekEventCreate(this.sql, id, input, creatorId, seriesId);

    if (existing === null || "error" in existing) return existing;

    return this.withCallStores(async stores => ({ event: await this.peekedEvent(existing.event, existing.quiet, stores) }));
  }

  async peekClearedPublishEdit(eventId: string, input: EventInput, expectedVersion: number): Promise<boolean> {
    return peekClearedPublishEdit(this.sql, eventId, input, expectedVersion);
  }

  async peekEditOperation(eventId: string, operation: EventEditOperation): Promise<EventEditChange | null> {
    const existing = peekEventEdit(this.sql, eventId, operation);

    if (existing === null || "error" in existing) return existing;

    return this.withCallStores(async stores => ({ event: await this.peekedEvent(existing.event, existing.quiet, stores), receipt: existing.receipt, replayed: true }));
  }

  async read(forRemoval = false): Promise<GuildEvent | null> {
    if (!forRemoval && this.store.deletion() !== null) return null;
    const saved = this.store.read();

    if (saved === null) return null;

    return this.withCallStores(async stores => {
      const snapshot = await this.seeded(saved, stores);
      const event = this.withOrganizer(snapshot);

      if (event.attendeeRole.mode === "none") return event;
      const roleId = event.attendeeRole.mode === "existing" ? event.attendeeRole.roleId : this.store.postRef("temporary-role");

      return roleId === null ? event : { ...event, attendeeRoleId: roleId };
    });
  }

  async effectiveAttendance(): Promise<GuildEvent | null> {
    if (this.store.deletion() !== null) return null;
    const saved = this.store.read();

    if (saved === null) return null;

    return this.withCallStores(async stores => {
      const projected = await this.effectiveRaidAttendance(saved, stores);
      const event = this.withOrganizer(projected);

      if (event.attendeeRole.mode === "none") return event;
      const roleId = event.attendeeRole.mode === "existing" ? event.attendeeRole.roleId : this.store.postRef("temporary-role");

      return roleId === null ? event : { ...event, attendeeRoleId: roleId };
    });
  }

  private async armReplayIfNeeded(change: EventSignupChange): Promise<void> {
    if ("event" in change && (this.store.needsDelivery(change.event) || this.hasPendingSignupWork()) && await this.ctx.storage.getAlarm() === null) {
      await this.arm();
    }
  }

  private async finishSignup(
    memberId: string,
    operation: SignupOperation | undefined,
    now: string,
    result: EventSignupChange,
    replayed: boolean,
    stores: EventObjectRun,
  ): Promise<EventSignupChange> {
    if (replayed) {
      await this.armReplayIfNeeded(result);
    } else if ("event" in result || result.receipt !== undefined) {
      await this.arm();
    }

    if (!("event" in result)) return result;

    const pendingSeq = operation === undefined && result.withdrawalOutcome === "pending" && result.decisionSeq !== undefined
      ? result.decisionSeq
      : undefined;

    let unkeyedOutcome: DischargedWithdrawalOutcome | undefined;
    const hadPending = this.store.hasPendingSignupObligations();
    const hadPendingCharacters = this.store.hasPendingSignupCharacters();

    if (hadPending) {
      if (pendingSeq !== undefined) this.obligationWaiters.set(pendingSeq, null);

      try {
        if (replayed) await this.markDue(stores, dueTimestamp(now));
        await this.drainSignupObligations(stores);
      } catch {
      } finally {
        if (pendingSeq !== undefined) {
          unkeyedOutcome = this.obligationWaiters.get(pendingSeq) ?? undefined;
          this.obligationWaiters.delete(pendingSeq);
        }
      }
    } else if (replayed && hadPendingCharacters) {
      await this.markDue(stores, dueTimestamp(now));
    }

    if (operation !== undefined && hadPending) {
      const refreshed = this.store.peekSignupReplay(memberId, operation);

      if (refreshed !== null && "event" in refreshed) {
        const withdrawalOutcome = refreshed.receipt?.outcome === "applied" ? refreshed.receipt.withdrawalOutcome : undefined;

        return withdrawalOutcome === undefined
          ? { event: this.withOrganizer(refreshed.event), receipt: refreshed.receipt, replayed }
          : { event: this.withOrganizer(refreshed.event), receipt: refreshed.receipt, replayed, withdrawalOutcome };
      }
    }

    const withdrawalOutcome = unkeyedOutcome ?? result.withdrawalOutcome;

    if (result.receipt === undefined && result.replayed === undefined && result.decisionSeq === undefined && withdrawalOutcome === undefined) {
      return { event: this.withOrganizer(result.event) };
    }

    return withdrawalOutcome === undefined
      ? { ...result, event: this.withOrganizer(result.event) }
      : { ...result, event: this.withOrganizer(result.event), withdrawalOutcome };
  }

  async signup(memberId: string, displayName: string, optionId: string | null, now: string, roles: readonly string[] = [], reason?: "departure", options?: SignupCallOptions): Promise<EventSignupChange> {
    const operation = options?.operation;

    if (options?.replayOnly === true) {
      if (operation === undefined) return { error: INVALID_SIGNUP_OPERATION_ERROR, status: 400 };
      const existing = this.store.peekSignupReplay(memberId, operation);

      if (existing === null) return { error: SIGNUP_OPERATION_NOT_FOUND_ERROR, status: 404, replayed: false };

      return "event" in existing ? { ...existing, event: this.withOrganizer(existing.event) } : existing;
    }

    return this.withCallStores(async stores => {
      if (operation !== undefined) {
        const existing = this.store.peekSignupReplay(memberId, operation);

        if (existing !== null) {
          return this.finishSignup(memberId, operation, now, existing, true, stores);
        }
      }

      if (options?.character !== undefined && !isValidSignupCharacter(options.character)) {
        return { error: INVALID_SIGNUP_CHARACTER_ERROR, status: 400 };
      }

      const current = this.store.read();

      const seededOptional = current !== null && current.kind === "raid" && !current.unofficial && current.optional === undefined
        ? (await this.seeded(current, stores)).optional
        : undefined;

      const optional = current?.optional ?? seededOptional;
      const isOfficialRaid = current !== null && current.kind === "raid" && !current.unofficial;
      const previous = isOfficialRaid && optionId !== null ? current.attendees.find(item => item.memberId === memberId && item.optionId === optionId) : undefined;
      let replaceReply: string | undefined;

      if (current !== null && previous !== undefined) {
        const effective = optional === undefined ? current : { ...current, optional };
        const rawDecision = (await stores(raidMemberDecisions(current.id, current.startsAt, [memberId], now))).get(memberId);

        const decision = rawDecision === undefined
          ? undefined
          : eventAwaitsRoster(effective) ? rawDecision : { ...rawDecision, rosterOmittedAt: null };

        if (decision !== undefined) {
          const priorAnswer: RaidAnswer = {
            joinedAt: previous.joinedAt,
            automatic: this.store.postRef(`auto:${memberId}`) !== null,
            memberSeq: this.store.memberDecisionSeq(memberId),
          };

          const nextAnswer: RaidAnswer = { joinedAt: now, automatic: false, memberSeq: null };

          if (supersededRaidAnswer(priorAnswer, decision) && !supersededRaidAnswer(nextAnswer, decision)) {
            replaceReply = previous.joinedAt;
          }
        }
      }

      const commit = () => this.store.signup(memberId, displayName, optionId, now, roles, reason, { optional, replaceReply, operation, source: options?.source, character: options?.character, updateRaidMarkers: true });

      const latest = this.store.read();
      const officialRaid = latest?.kind === "raid" && !latest.unofficial && this.store.deletion() === null;
      const needsWithdrawalDue = optionId === null && reason === undefined && officialRaid;
      const needsCharacterDue = operation !== undefined && options?.character !== undefined && optionId !== null && reason === undefined && officialRaid;

      const result = needsWithdrawalDue || needsCharacterDue
        ? await this.serial(async () => {
          await this.writeDue(dueTimestamp(now), stores);

          return commit();
        })
        : commit();

      return this.finishSignup(memberId, operation, now, result, result.replayed === true, stores);
    });
  }

  private async confirmReplayEvent(event: GuildEvent, stores: EventObjectRun, seededOptional?: boolean): Promise<GuildEvent> {
    await this.armReplayIfNeeded({ event });

    const resolved = seededOptional === undefined
      ? await this.seeded(event, stores)
      : event.optional === undefined ? { ...event, optional: seededOptional } : event;

    return this.withOrganizer(resolved);
  }

  private async confirmEditReplay(result: EventEditChange, stores: EventObjectRun, seededOptional?: boolean): Promise<EventEditChange> {
    if ("error" in result) return result;
    const event = await this.confirmReplayEvent(result.event, stores, seededOptional);

    return result.receipt === undefined
      ? { event, replayed: true }
      : { event, receipt: result.receipt, replayed: true };
  }

  private findEditReplay(
    input: EventInput,
    version: number,
    now: string,
    operation: EventEditOperation | undefined,
    stores: EventObjectRun,
    seededOptional?: boolean,
  ): { readonly replay: Promise<EventEditChange> } | { readonly event: GuildEvent | null } {
    if (operation !== undefined) {
      const existing = this.store.peekEditOperation(operation);

      if (existing !== null) return { replay: this.confirmEditReplay(existing, stores, seededOptional) };
    }

    const event = this.store.read();

    if (
      event !== null
      && this.store.deletion() === null
      && event.status !== "cancelled"
      && Date.parse(event.startsAt) > Date.parse(now)
      && this.store.matchesClearedPublishEdit(event, input, version)
    ) {
      return { replay: this.confirmReplayEvent(event, stores, seededOptional).then(resolved => ({ event: resolved })) };
    }

    return { event };
  }

  async edit(input: EventInput, version: number, now: string, options?: EventEditCallOptions): Promise<EventEditChange> {
    return this.withCallStores(async (stores, http, context) => {
      const operation = options?.operation;
      const initial = this.findEditReplay(input, version, now, operation, stores);

      if ("replay" in initial) return initial.replay;
      let { event } = initial;

      const seededOptional = event !== null && event.kind === "raid" && !event.unofficial && event.optional === undefined && input.optional === undefined
        ? (await this.seeded(event, stores)).optional
        : undefined;

      if (seededOptional !== undefined) {
        const afterSeed = this.findEditReplay(input, version, now, operation, stores, seededOptional);

        if ("replay" in afterSeed) return afterSeed.replay;
        event = afterSeed.event;
      }

      if (event !== null && input.publishAt !== event.publishAt) {
        const editGuard = canEditCardPublishAt(this.store.cardKeys(event.id));

        if (editGuard !== "allowed") {
          return { error: editGuard === "posted" ? "The post time cannot change after the event card was sent." : "The event card is being posted. Try again in a moment.", status: 409 };
        }
      }

      const cleared = event !== null && input.publishAt === null && event.publishAt !== null;

      const result = this.store.edit(cleared ? { ...input, publishAt: now } : input, version, now, {
        optional: seededOptional,
        clearedPublishAt: cleared,
        editOperation: operation,
      });

      if ("event" in result && result.replayed === true) return this.confirmEditReplay(result, stores, seededOptional);

      if ("error" in result && (result.conflict === "key_conflict" || result.status === 400 && operation !== undefined && result.error === INVALID_EDIT_OPERATION_ERROR)) {
        return result;
      }

      await this.arm();

      if (!("error" in result)) await this.index(result.event, stores, http, context, { refreshLoot: true });

      const settled = await this.settled(result, stores);

      if ("event" in settled && "event" in result && result.receipt !== undefined) {
        return { event: settled.event, receipt: result.receipt, replayed: false };
      }

      return settled;
    });
  }

  async transition(status: "published" | "cancelled", now: string, expectedVersion?: number): Promise<EventChange> {
    const result = this.store.transition(status, now, expectedVersion);

    if ("error" in result) return result;

    return this.withCallStores(async (stores, http, context) => {
      await this.arm();
      await this.index(result.event, stores, http, context, { refreshLoot: true });

      return this.settled(result, stores);
    });
  }

  async remove(expectedVersion: number): Promise<EventRemoval> {
    return this.withCallStores(async (stores, http, context) => {
      const event = this.store.read();

      if (event !== null && await this.hasCalendarCopies(event.id, stores)) return { error: "Remove this run from linked calendars before deletion.", status: 409 };
      const result = this.store.beginRemoval(expectedVersion);

      if (!("pending" in result)) return result;
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      await this.markDue(stores);
      await this.delivery?.catch(() => undefined);
      await this.wakeWith(stores, http, context);

      return { removed: true };
    });
  }

  async repostCard(): Promise<EventChange> {
    return this.withCallStores(async (stores, http, context) => {
      const event = this.store.read();

      if (event === null || this.store.deletion() !== null) return { error: "Event not found.", status: 404 };

      if (isCardConfirmedPosted(this.store.cardKeys(event.id))) return { event: this.withOrganizer(await this.seeded(event, stores)) };

      if (event.status !== "published") return { error: "This event is not published, so no card is posted.", status: 409 };
      this.store.applyCard(event.id, { type: "officerReposts" });
      await this.arm();
      await this.markDue(stores);

      try { await this.wakeWith(stores, http, context); }
      catch { return { error: "Discord did not take the card. The bot tries again in a minute.", status: 409 }; }

      const posted = this.store.read();

      return posted?.cardPosted === true ? { event: this.withOrganizer(await this.seeded(posted, stores)) } : { error: "The card is not posted yet. The post time has not come, or Discord is not ready.", status: 409 };
    });
  }

  async moveCard(channelId: string, now: string, expected?: MoveCardExpectation): Promise<EventChange> {
    return this.withCallStores(async (stores, http, context) => {
      let event = this.store.read();

      if (event === null || this.store.deletion() !== null) return { error: "Event not found.", status: 404 };

      if (event.channelId !== channelId || expected !== undefined) {
        if (expected !== undefined && (event.id !== expected.eventId || event.channelId !== expected.channelId || event.optional !== undefined && event.optional !== expected.optional)) {
          return { error: STALE_CARD_MOVE_ERROR, status: 409 };
        }

        if (event.channelId !== channelId && !canMoveRaidCard(event)) return { error: INELIGIBLE_CARD_MOVE_ERROR, status: 409 };

        while (true) {
          while (this.delivery !== undefined) await this.delivery.catch(() => undefined);
          const latest = this.store.read();

          if (latest === null || this.store.deletion() !== null) return { error: "Event not found.", status: 404 };

          if (expected !== undefined && (latest.id !== expected.eventId || latest.channelId !== expected.channelId)) {
            return { error: STALE_CARD_MOVE_ERROR, status: 409 };
          }

          if (latest.channelId !== channelId && !canMoveRaidCard(latest)) return { error: INELIGIBLE_CARD_MOVE_ERROR, status: 409 };

          if (expected !== undefined) {
            let effectiveOptional = latest.optional;

            if (effectiveOptional === undefined) {
              const resolved = (await this.seeded(latest, stores)).optional === true;
              const afterSeed = this.store.read();

              if (this.delivery !== undefined || afterSeed === null || this.store.deletion() !== null || afterSeed.version !== latest.version || afterSeed.cardUnconfirmed !== latest.cardUnconfirmed) {
                continue;
              }

              effectiveOptional = resolved;
            }

            if (effectiveOptional !== expected.optional) return { error: STALE_CARD_MOVE_ERROR, status: 409 };
          }

          if (latest.channelId !== channelId) this.store.moveChannel(channelId, now);
          event = latest;
          break;
        }
      }

      await this.arm();
      await this.markDue(stores);
      await this.wakeWith(stores, http, context);

      return { event: this.withOrganizer(await this.seeded(this.store.read() ?? event, stores)) };
    });
  }

  async confirmCard(): Promise<EventChange> {
    return this.withCallStores(async (stores, http, context) => {
      const event = this.store.read();

      if (event === null || this.store.deletion() !== null) return { error: "Event not found.", status: 404 };

      if (isCardConfirmedPosted(this.store.cardKeys(event.id))) return { event: this.withOrganizer(await this.seeded(event, stores)) };
      const key = cardKeyNames(event.id).card;
      const found = await this.findCard(event.channelId, key, stores, http);

      if (found === null) return { error: "No card found.", status: 404 };
      this.store.savePostRef(key, `${event.channelId}:${found}`);
      this.store.applyCard(event.id, { type: "officerConfirmed" });
      await this.arm();
      const marked = this.store.read();

      if (marked === null) return { error: "Event not found.", status: 404 };
      await this.index(marked, stores, http, context);

      return { event: this.withOrganizer(await this.seeded(marked, stores)) };
    });
  }

  private hasCalendarCopies(id: string, stores: EventObjectRun): Promise<boolean> {
    return stores(Effect.flatMap(EventCalendarStore, store => store.hasCalendarCopies(id)));
  }

  private async flushRemoval(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    await this.indexWork.catch(() => undefined);

    if (await this.hasCalendarCopies(event.id, stores)) throw new Error("Run deletion is waiting for linked calendar cleanup.");
    await stores(Effect.flatMap(EventIndexStore, store => store.deleteIndexIfNoCalendarCopies(event.id)));

    if (await this.hasCalendarCopies(event.id, stores)) throw new Error("Run deletion is waiting for linked calendar cleanup.");
    let thread = this.store.postRef("event-thread");
    const card = this.store.postRef(`event:${event.id}:card`);

    if (thread === null && event.createThread && card !== null) {
      const messageId = card.split(":")[1];

      if (messageId === undefined) throw new Error("The run card reference is invalid.");

      try {
        const recovered = await this.discord(stores, adminRead(this.env, http, `/channels/${messageId}`, decodeRecoveredThread));

        if (recovered.id !== messageId || recovered.guild_id !== this.env.DISCORD_GUILD_ID || recovered.parent_id !== event.channelId) {
          throw new Schema.SchemaError(new SchemaIssue.InvalidValue({ message: "Recovered thread did not match expected event target" }));
        }

        thread = recovered.id;
        this.store.setPostRef("event-thread", thread);
      } catch (error) {
        if (!(error instanceof AdminHttpError) || error.status !== 404) throw error;
      }
    }

    if (thread !== null) {
      await this.removeDiscordResource(`/channels/${thread}`, stores, http);
      this.store.forgetPostRef("event-thread");
    }

    await this.syncAttendance(event, null, stores, http);

    for (const saved of this.store.postRefs(`event:${event.id}:`)) {
      const reference = /^(\d{17,20}):(\d{17,20})$/u.exec(saved.result_ref);

      if (reference === null) continue;
      await this.removeDiscordResource(`/channels/${reference[1]}/messages/${reference[2]}`, stores, http);
      this.store.forgetPostRef(saved.job_key);
    }

    if (await this.hasCalendarCopies(event.id, stores)) throw new Error("Run deletion is waiting for linked calendar cleanup.");
    this.store.finishRemoval();
    await this.ctx.storage.deleteAlarm();
  }

  private postLedger(): PostOnceLedger {
    return {
      readResultRef: id => Effect.sync(() => this.store.postRef(id)),
      setResultRef: (id, value) => Effect.sync(() => { this.store.savePostRef(id, value); }),
      readAttempt: (jobKey, channelId) => Effect.sync(() => this.store.postAttempt(jobKey, channelId)),
      beginAttempt: (jobKey, channelId, headBeforePost) => Effect.suspend(() =>
        this.store.beginPostAttempt(jobKey, channelId, headBeforePost) ? Effect.void : Effect.fail(new PostOnceError("unconfirmed", "A post-once attempt is already recorded"))),
      updateAttempt: (jobKey, channelId, progress) => Effect.suspend(() =>
        this.store.updatePostAttempt(jobKey, channelId, progress) ? Effect.void : Effect.fail(new PostOnceError("unconfirmed", "Post-once attempt record is missing"))),
      clearAttempt: (jobKey, channelId) => Effect.sync(() => { this.store.clearPostAttempt(jobKey, channelId); }),
    };
  }

  private postTransport(stores: EventObjectRun, http: DiscordFetch, createMessage: DiscordMessageTransport["createMessage"]): DiscordMessageTransport {
    return {
      listMessages: (channelId, limit, options) => adminRead(this.env, http, discordMessagesPath(channelId, limit, options), decodeMessages),
      createMessage,
      isRefusal: error => error instanceof AdminHttpError && isDefiniteRefusalStatus(error.status),
      verifyHistoryReadable: createHistoryReadabilityVerifier({
        guildId: this.env.DISCORD_GUILD_ID,
        readBotUserId: this.botUserId(http),
        getResponse: path => adminDiscord(this.env, http, path),
        isAccessError: error => error instanceof AdminHttpError && isHistoryAccessStatus(error.status),
      }),
    };
  }

  private async post(stores: EventObjectRun, http: DiscordFetch, key: string, event: GuildEvent, message: DiscordMessagePayload, destinationId = event.channelId): Promise<string> {
    const card = key === cardKeyNames(event.id).card;

    const createMessage: DiscordMessageTransport["createMessage"] = (channelId, payload) => Effect.suspend(() => {
      const current = this.store.read();

      if (current === null || current.status !== event.status || current.startsAt !== event.startsAt || current.publishAt !== event.publishAt) {
        this.store.clearPostAttempt(key, channelId);

        return Effect.fail(new Error("Event delivery state changed."));
      }

      return card
        ? this.postCard(event, channelId, payload, stores, http)
        : Effect.try({ try: () => decodeJson(JSON.parse(JSON.stringify(payload))), catch: toError }).pipe(
          Effect.flatMap(body => adminDiscord(this.env, http, `/channels/${channelId}/messages`, "POST", body)),
          Effect.flatMap(decoded(decodeMessage)),
        );
    }).pipe(failOnThrow);

    const ref = await stores(postOnce({ jobId: key, jobKey: key, channelId: destinationId, message }, {
      ledger: this.postLedger(),
      transport: this.postTransport(stores, http, createMessage),
      readBotUserId: this.botUserId(http),
    }).pipe(Effect.mapError(cause => new D1Failed({ operation: "events-object.post", cause }))));

    if (card) this.store.applyCard(event.id, { type: "answered" });

    return ref;
  }

  private postCard(event: GuildEvent, channelId: string, payload: DiscordMessagePayload, stores: EventObjectRun, http: DiscordFetch): Effect.Effect<DiscordMessageRecord, Error> {
    return Effect.gen({ self: this }, function* () {
      const key = cardKeyNames(event.id).card;
      const started = this.store.applyCard(event.id, { type: "attemptStarted", now: Date.now() });

      if (started === null || started.nonce === null) return yield* Effect.fail(new Error("Card attempt could not start."));
      const { nonce } = started;
      const body = yield* Effect.try({ try: () => decodeJson(JSON.parse(JSON.stringify({ ...payload, nonce, enforce_nonce: true }))), catch: toError });

      for (let attempt = 0; attempt < CARD_TRIES; attempt++) {
        const posted = yield* adminDiscord(this.env, http, `/channels/${channelId}/messages`, "POST", body).pipe(
          Effect.flatMap(decoded(decodeMessage)),
          Effect.map(Option.some),
          Effect.catch((error): Effect.Effect<Option.Option<DiscordMessageRecord>, AdminHttpError> => {
            if (!(error instanceof AdminHttpError && refusedByDiscord(error))) return Effect.succeed(Option.none());
            this.store.applyCard(event.id, { type: "refused" });

            return Effect.fail(error);
          }),
        );

        if (Option.isSome(posted)) return posted.value;
      }

      const recovered = yield* this.recoverCardAttempt(key, channelId, stores, http).pipe(
        Effect.mapError(error => error instanceof AdminHttpError && isDefiniteRefusalStatus(error.status) ? new Error("The signup card recovery read failed.", { cause: error }) : error),
      );

      if (recovered === null) {
        this.store.applyCard(event.id, { type: "noAnswer", version: event.version });

        return yield* Effect.fail(new CardUnconfirmedError("The signup card post has no answer."));
      }

      const prefix = `${channelId}:`;

      if (!recovered.startsWith(prefix)) return yield* Effect.fail(new Error("Recovered signup card reference has an unexpected channel."));

      return { id: recovered.slice(prefix.length), channel_id: channelId };
    }).pipe(failOnThrow);
  }

  private recoverCardAttempt(key: string, channelId: string, stores: EventObjectRun, http: DiscordFetch): Effect.Effect<string | null, Error> {
    return recoverPostOnce(
      { jobId: key, jobKey: key, channelId },
      {
        ledger: this.postLedger(),
        transport: this.postTransport(stores, http, () => Effect.fail(new Error("Card recovery cannot create a message."))),
        readBotUserId: this.botUserId(http),
      },
    ).pipe(
      Effect.catch((error): Effect.Effect<string | null, Error> => {
        if (error instanceof PostOnceError && error.reason === "incomplete") return Effect.fail(error);

        if (!(error instanceof PostOnceError) && !(error instanceof AdminHttpError && isHistoryAccessStatus(error.status))) return Effect.fail(error);

        return Effect.succeed(null);
      }),
    );
  }

  private botUserId(http: DiscordFetch): Effect.Effect<string, Error> {
    return Effect.suspend(() => {
      const known = this.botId;

      if (known !== undefined) return Effect.succeed(known);

      return adminRead(this.env, http, "/users/@me", decodeIdRecord).pipe(
        Effect.tap(record => Effect.sync(() => { this.botId = record.id; })),
        Effect.map(record => record.id),
      );
    });
  }

  private async findCard(channelId: string, key: string, stores: EventObjectRun, http: DiscordFetch, unique = false): Promise<string | null> {
    try {
      const botId = await this.discord(stores, this.botUserId(http));
      const marker = `${DISCORD_POST_MARKER_PREFIX}${key}`;
      const messages = await this.discord(stores, adminRead(this.env, http, `/channels/${channelId}/messages?limit=100`, decodeMessages));
      const matches = messages.filter(message => message.author?.id === botId && hasPostMarker(message, marker));

      if (unique && matches.length > 1) return null;

      return matches[0]?.id ?? null;
    } catch { return null; }
  }

  private async noteUnconfirmed(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    const channelId = officersChannel(this.env);
    const since = this.store.cardUnconfirmed(event.id);

    if (channelId === null || since === null) return;
    const where = `<#${event.channelId}>`;

    const message: DiscordMessagePayload = event.version === since
      ? {
        embeds: [{ title: `Check signup card · ${event.title}`, description: `Discord did not confirm the signup card for **${event.title}** (<t:${Math.floor(Date.parse(event.startsAt) / 1_000)}:F>). Check ${where}, then pick one button below.` }],
        components: [{ type: 1, components: [
          { type: 2, style: 1, label: "Repost card", custom_id: await signCommandId("event", "cardnew", event.id, this.env.FORM_SECRET) },
          { type: 2, style: 2, label: "Card is in the channel", custom_id: await signCommandId("event", "cardok", event.id, this.env.FORM_SECRET) },
        ] }],
        allowed_mentions: { parse: [] },
      }
      : { content: event.status === "cancelled" ? `${event.title} is cancelled. I could not confirm its signup card. If a card is in ${where}, remove it by hand.`
        : `${event.title} changed. I could not confirm its signup card. If a card is in ${where}, change it by hand.`, allowed_mentions: { parse: [] } };

    try { await this.post(stores, http, `event:${event.id}:unconfirmed-note:${event.version}`, event, message, channelId); }
    catch { console.warn(JSON.stringify({ event: "event_delivery", outcome: "unconfirmed_note_pending", eventId: event.id })); }
  }

  private async settleStaleAttempt(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    const key = cardKeyNames(event.id).card;
    const keys = this.store.cardKeys(event.id);
    const attempt = this.store.postAttempt(key, event.channelId);

    if (!hasStaleCardAttempt(keys, attempt !== null)) return;
    const staleState = stepCard(cardStateOf(keys), { type: "staleFound" });

    if (staleState === null) return;

    if (this.store.postRef(key) !== null) {
      this.store.applyCard(event.id, { type: "recovered" }, staleState);

      return;
    }

    if (attempt !== null && attempt.origin !== "legacy") {
      const recovered = await this.discord(stores, this.recoverCardAttempt(key, event.channelId, stores, http));

      if (recovered !== null) {
        this.store.applyCard(event.id, { type: "recovered" }, staleState);

        return;
      }

      this.store.applyCard(event.id, { type: "noAnswer", version: event.version }, staleState);

      return;
    }

    const found = await this.findCard(event.channelId, key, stores, http, true);

    if (found === null) this.store.applyCard(event.id, { type: "noAnswer", version: event.version }, staleState);
    else { this.store.savePostRef(key, `${event.channelId}:${found}`); this.store.applyCard(event.id, { type: "recovered" }, staleState); }
  }

  async reconcileRole(eventId: string, memberId: string, roleId: string): Promise<void> {
    if (!/^[a-f0-9]{16}$/u.test(eventId) || !/^\d{17,20}$/u.test(memberId) || !/^\d{17,20}$/u.test(roleId)) throw new Error("Invalid event role reference.");

    return this.withCallStores((stores, http) => {
      const work = this.roleDelivery.catch(() => {}).then(async () => {
        if (this.env.EVENT_OBJECT === undefined) throw new Error("Event role coordination is unavailable.");
        this.store.setPostRef(`role-claim:${eventId}`, "pending");
        let ownerEvent: GuildEvent | null = null;

        for (const claim of this.store.postRefs("role-claim:")) {
          const sourceStub = this.env.EVENT_OBJECT.getByName(claim.job_key.slice("role-claim:".length));
          const rawSource = sourceStub.effectiveAttendance === undefined ? await sourceStub.read() : await sourceStub.effectiveAttendance();
          const source = rawSource === null ? null : sourceStub.effectiveAttendance === undefined ? await this.effectiveRaidAttendance(rawSource, stores) : rawSource;

          const desired = source !== null && source.status === "published" && Date.parse(source.endsAt) > Date.now() && source.attendeeRoleId === roleId
            && source.attendees.some(attendee => attendee.memberId === memberId && attendee.status === "confirmed" && source.options.some(option => option.id === attendee.optionId && option.reminders));

          this.store.setPostRef(claim.job_key, desired ? "yes" : "no");

          if (desired) ownerEvent = source;
        }

        const claimed = ownerEvent !== null;
        let baseline = this.store.postRef("role-baseline");

        if (baseline === null) {
          if (!claimed) return;
          const member = await this.discord(stores, adminRead(this.env, http, `/guilds/${this.env.DISCORD_GUILD_ID}/members/${memberId}`, decodeMemberRoles));
          baseline = member.roles.includes(roleId) ? "preexisting" : "owned";
          this.store.setPostRef("role-baseline", baseline);
        }

        if (baseline === "preexisting") {
          if (!claimed) this.store.forgetPostRef("role-baseline");

          return;
        }

        const applied = this.store.postRef("role-applied");

        if (ownerEvent !== null && applied !== "present") {
          const lookup = withDiscordGlobalLimit(fetch, http.globalLimitUntil);
          const actor = await stores(loadEventActor(this.env, lookup, ownerEvent.creatorId));

          if (actor instanceof Response || !actor.canManage || !(await this.discord(stores, eventRoles(this.env, lookup, actor, "delivery"))).some(role => role.id === roleId && role.assignable)) throw new Error("The attendee role no longer passes its permission check.");
          await this.discord(stores, adminDiscord(this.env, http, `/guilds/${this.env.DISCORD_GUILD_ID}/members/${memberId}/roles/${roleId}`, "PUT"));
          this.store.setPostRef("role-applied", "present");
        } else if (!claimed && applied !== "absent") {
          await this.removeDiscordResource(`/guilds/${this.env.DISCORD_GUILD_ID}/members/${memberId}/roles/${roleId}`, stores, http);
          this.store.forgetPostRef("role-baseline");
          this.store.forgetPostRef("role-applied");
        }
      });

      this.roleDelivery = work;

      return work;
    });
  }

  private async temporaryRole(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch): Promise<string> {
    const saved = this.store.postRef("temporary-role");

    if (saved !== null) return saved;
    const name = `tiger-event-${event.id}`;
    const roles = await this.discord(stores, adminRead(this.env, http, `/guilds/${this.env.DISCORD_GUILD_ID}/roles`, decodeGuildRoles));
    const pending = this.store.postRef("temporary-role-intent");
    const matching = roles.filter(role => role.name === name);
    const recoverable = pending === null ? [] : matching.filter(role => role.permissions === "0" && !role.managed && Number((BigInt(role.id) >> 22n) + 1420070400000n) >= Number(pending));

    if (matching.length > 0 && (matching.length !== 1 || recoverable.length !== 1)) throw new Error("The temporary attendee role identity is ambiguous.");
    const recovered = recoverable[0];

    if (recovered !== undefined) { this.store.setPostRef("temporary-role", recovered.id);

 return recovered.id; }

    this.store.setPostRef("temporary-role-intent", String(Date.now()));
    const role = await this.discord(stores, adminDiscord(this.env, http, `/guilds/${this.env.DISCORD_GUILD_ID}/roles`, "POST", { name, permissions: "0", mentionable: false }, `Event ${event.id} attendee role`).pipe(Effect.flatMap(decoded(decodeIdRecord))));
    this.store.setPostRef("temporary-role", role.id);

    return role.id;
  }

  private async syncAttendance(event: GuildEvent, cardRef: string | null, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    const active = event.status === "published" && Date.parse(event.endsAt) > Date.now();
    const attendees = active ? event.attendees.filter(attendee => attendee.status === "confirmed" && event.options.some(option => option.id === attendee.optionId && option.reminders)) : [];
    const roleId = event.attendeeRole.mode === "existing" ? event.attendeeRole.roleId : active && event.attendeeRole.mode === "temporary" ? await this.temporaryRole(event, stores, http) : null;
    const desired = new Set(attendees.map(attendee => attendee.memberId));

    if (roleId !== null) for (const memberId of desired) this.store.setPostRef(`attendee-role:${roleId}:${memberId}`, "pending");
    const allClaims = this.store.postRefs("attendee-role:");

    for (const claim of allClaims) {
      const [, assignedRole, memberId] = claim.job_key.split(":");

      if (assignedRole === undefined || memberId === undefined || this.env.EVENT_OBJECT === undefined) throw new Error("Invalid event role claim.");
      const coordinator = this.env.EVENT_OBJECT.getByName(`role:${memberId}:${assignedRole}`);

      if (coordinator.reconcileRole === undefined) throw new Error("Event role coordination is unavailable.");
      this.effects++;
      await coordinator.reconcileRole(event.id, memberId, assignedRole);

      if (assignedRole !== roleId || !desired.has(memberId)) this.store.forgetPostRef(claim.job_key);
    }

    if (event.attendeeRole.mode !== "temporary" || !active) {
      const temporary = this.store.postRef("temporary-role");

      if (temporary !== null) {
        const retained = event.attendeeRole.mode === "existing" && event.attendeeRole.roleId === temporary;

        if (!retained) {
          const roles = await this.discord(stores, adminRead(this.env, http, `/guilds/${this.env.DISCORD_GUILD_ID}/roles`, decodeGuildRoles));
          const current = roles.find(role => role.id === temporary);

          if (current?.name === `tiger-event-${event.id}` && current.permissions === "0" && !current.managed) await this.removeDiscordResource(`/guilds/${this.env.DISCORD_GUILD_ID}/roles/${temporary}`, stores, http);
        }

        this.store.forgetPostRef("temporary-role");
        this.store.forgetPostRef("temporary-role-intent");
      }
    }

    const threadAttendees = active && event.kind !== "general" ? event.attendees : attendees;
    const desiredThreadMembers = new Set(threadAttendees.map(attendee => attendee.memberId));
    let threadId = this.store.postRef("event-thread");

    if (event.createThread && active && cardRef !== null && threadId === null) {
      const messageId = cardRef.split(":")[1];
      const message = await this.discord(stores, adminRead(this.env, http, `/channels/${event.channelId}/messages/${messageId}`, decodeMessageThread));
      threadId = message.thread?.id ?? (await this.discord(stores, adminDiscord(this.env, http, `/channels/${event.channelId}/messages/${messageId}/threads`, "POST", { name: event.title.slice(0, 100), auto_archive_duration: 1440 }).pipe(Effect.flatMap(decoded(decodeIdRecord))))).id;
      this.store.setPostRef("event-thread", threadId);
    }

    if (threadId === null) return;
    const resume = this.store.postRef("thread-members-resume");

    if (resume !== null) {
      if (Number(resume) > Date.now()) return;
      this.store.forgetPostRef("thread-members-resume");
    }

    const removedMembers = this.store.postRefs("thread-member:").filter(prior => !active || !event.createThread || !desiredThreadMembers.has(prior.job_key.slice("thread-member:".length)));

    if (removedMembers.length > 0 || active && event.createThread && threadAttendees.some(attendee => this.store.postRef(`thread-member:${attendee.memberId}`) !== "added")) {
      await this.discord(stores, adminDiscord(this.env, http, `/channels/${threadId}`, "PATCH", { archived: false, locked: false }));
      this.store.setPostRef("thread-state", "open");
    }

    for (const attendee of event.createThread ? threadAttendees : []) {
      if (this.store.postRef(`thread-member:${attendee.memberId}`) === "added") continue;
      this.store.setPostRef(`thread-member:${attendee.memberId}`, "pending");

      if (!await this.changeThreadMember(threadId, attendee.memberId, "PUT", stores, http)) return;
      this.store.setPostRef(`thread-member:${attendee.memberId}`, "added");
    }

    for (const prior of removedMembers) {
      if (!await this.changeThreadMember(threadId, prior.job_key.slice("thread-member:".length), "DELETE", stores, http)) return;
      this.store.forgetPostRef(prior.job_key);
    }

    const threadState = active && event.createThread ? "open" : "closed";

    if (this.store.postRef("thread-state") !== threadState) {
      await this.discord(stores, adminDiscord(this.env, http, `/channels/${threadId}`, "PATCH", { archived: threadState === "closed", locked: threadState === "closed" }));
      this.store.setPostRef("thread-state", threadState);
    }
  }

  private async changeThreadMember(threadId: string, memberId: string, method: "PUT" | "DELETE", stores: EventObjectRun, http: DiscordFetch): Promise<boolean> {
    if (Number(this.store.postRef("thread-members-resume")) > Date.now()) return false;
    let response: Response;

    try { response = await this.discord(stores, adminDiscord(this.env, http, `/channels/${threadId}/thread-members/${memberId}`, method)); }
    catch (error) {
      if (!(error instanceof AdminHttpError && error.status === 429)) throw error;
      const waitMs = Math.max(1_000, error.retryAfterMs ?? RATE_LIMIT_FALLBACK_MS);

      this.store.setPostRef("thread-members-resume", String(Date.now() + waitMs));
      console.info(JSON.stringify({ event: "event_delivery", outcome: "thread_members_waiting", waitMs }));

      return false;
    }

    const resetAfter = Number(response.headers.get("x-ratelimit-reset-after"));

    if (response.headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(resetAfter) && resetAfter > 0) {
      this.store.setPostRef("thread-members-resume", String(Date.now() + Math.ceil(resetAfter * 1_000)));
    }

    return true;
  }

  private async finishCardMove(eventId: string, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    const card = this.store.postRef("card-move:card");
    const thread = this.store.postRef("card-move:thread");

    if (this.store.postRef(`event:${eventId}:card`) === null) return;

    for (const [key, path] of [
      ["card-move:thread", thread === null ? null : `/channels/${thread}`],
      ["card-move:card", card === null ? null : `/channels/${card.replace(":", "/messages/")}`],
    ] as const) {
      if (path === null) continue;

      try { await this.removeDiscordResource(path, stores, http); }
      catch (error) {
        if (!(error instanceof AdminHttpError) || error.status !== 403) throw error;
      }

      this.store.forgetPostRef(key);
    }
  }

  private async announceMove(event: GuildEvent, stores: EventObjectRun, http: DiscordFetch): Promise<void> {
    const seen = this.store.postRef("start-seen");

    if (seen === event.startsAt) return;
    const thread = this.store.postRef("event-thread");

    if (seen === null || thread === null || event.status !== "published" || Date.parse(event.startsAt) <= Date.now()) {
      this.store.setPostRef("start-seen", event.startsAt);

      return;
    }

    const effective = await this.effectiveRaidAttendance(event, stores);
    const users = effective.attendees.filter(attendee => attendee.status === "confirmed").map(attendee => attendee.memberId).slice(0, 50);
    const text = `Heads up: this run moved to ${discordTime(event.startsAt, "F")} (organizer time: ${eventZoneTime(event.startsAt, event.timeZone)}).`;

    try {
      await this.post(stores, http, `event:${event.id}:moved:${seen}>${event.startsAt}`, event, { content: `${users.map(id => `<@${id}>`).join(" ")} ${text}`.trim(), allowed_mentions: { parse: [], users } }, thread);
    } catch (error) {
      if (error instanceof AdminHttpError && (error.status === 403 || error.status === 404)) {
        console.warn(JSON.stringify({ event: "event_delivery", outcome: "move_notice_skipped", eventId: event.id, status: error.status }));
        this.store.setPostRef("start-seen", event.startsAt);

        return;
      }

      console.warn(JSON.stringify({ event: "event_delivery", outcome: "move_notice_pending", eventId: event.id }));

      return;
    }

    this.store.setPostRef("start-seen", event.startsAt);
  }

  private async expireUnconfirmedRaid(stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext): Promise<"expired" | "confirmed" | "skip"> {
    const current = this.store.read();

    if (current === null || this.store.deletion() !== null) return "skip";
    const keys = this.store.cardKeys(current.id);
    const cardKey = cardKeyNames(current.id).card;

    if (
      current.status !== "published"
      || isCardPosted(keys)
      || cardUnconfirmedVersion(keys) !== null
      || cardAttemptStartedAt(keys) !== null
      || this.store.postAttempt(cardKey, current.channelId) !== null
    ) {
      return "skip";
    }

    const seeded = await this.seeded(current, stores);
    const nowMs = Date.now();

    if (!eventAwaitsRoster(seeded) || nowMs < Date.parse(seeded.startsAt)) return "skip";

    if (await stores(confirmedProposalId(current.id)) !== null) return "confirmed";
    const nowIso = new Date(nowMs).toISOString();

    const raidExpiry = await stores(Effect.flatMap(EventRaidStore, store => store.expireUnconfirmedRaid({
      eventId: current.id,
      now: nowIso,
      reason: UNCONFIRMED_ROSTER_CANCEL_REASON,
      heldUntil: current.publishAt ?? current.updatedAt,
      expectedVersion: current.version,
    })));

    if (raidExpiry === "confirmed") return "confirmed";

    if (raidExpiry !== "expired") {
      if (this.store.read()?.version !== current.version) await this.arm();

      return "skip";
    }

    const expired = this.store.expireUnconfirmed(current.version, nowIso, UNCONFIRMED_ROSTER_CANCEL_REASON);

    if ("error" in expired) {
      if (this.store.read()?.version !== current.version) await this.arm();

      return "skip";
    }

    await this.index(expired.event, stores, http, context);

    if (this.store.read()?.version !== expired.event.version) {
      await this.arm();

      return "skip";
    }

    this.store.delivered(expired.event.version);
    await this.ctx.storage.deleteAlarm();

    return "expired";
  }

  private async flush(stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext): Promise<boolean> {
    let event = this.store.read();

    if (event === null) return false;

    await this.settleStaleAttempt(event, stores, http);
    event = this.store.read();

    if (event === null) return false;

    if (this.store.deletion() === "pending") {
      if (this.store.hasPendingSignupObligations()) await this.drainSignupObligations(stores);

      await this.flushRemoval(event, stores, http);

      return false;
    }

    if (event.seriesId !== undefined && event.status === "published") {
      const seriesId = event.seriesId;
      const stoppedAt = await stores(Effect.flatMap(EventSeriesStore, store => store.readCancelledUpdatedAt(seriesId)));

      if (stoppedAt !== null && Date.parse(event.endsAt) > Date.parse(stoppedAt)) {
        const change = this.store.transition("cancelled", stoppedAt);

        if ("error" in change) throw new Error(change.error);
        event = change.event;
      }
    }

    await this.index(event, stores, http, context);
    event = this.store.read();

    if (event === null) return false;
    const wasPosted = event.cardPosted === true;
    const wasUnconfirmed = event.cardUnconfirmed === true;
    const prior = this.store.postRef(`event:${event.id}:card`);
    const nowTime = Date.now();
    const cleanupKey = `event:${event.id}:cleaned`;

    if (event.autoDelete && (event.status === "cancelled" || nowTime >= Date.parse(event.endsAt))) {
      if (prior !== null && this.store.postRef(cleanupKey) === null) {
        await this.removeDiscordResource(`/channels/${event.channelId}/messages/${prior.split(":")[1]}`, stores, http);
        this.store.savePostRef(cleanupKey, "complete");
      }

      await this.syncAttendance(event, null, stores, http);
      this.store.delivered(event.version);

      return false;
    }

    if (event.status === "published" && event.cardPosted !== true && event.cardUnconfirmed !== true && prior === null) {
      if (eventAwaitsRoster(await this.seeded(event, stores))) {
        const deadline = rosterPostTime(event.startsAt);
        const startsAtMs = Date.parse(event.startsAt);

        if (nowTime < deadline) {
          await this.ctx.storage.setAlarm(deadline);

          return false;
        }

        if (Date.now() >= startsAtMs) {
          const outcome = await this.expireUnconfirmedRaid(stores, http, context);

          if (outcome === "expired") return true;

          if (outcome === "skip") return false;
        } else if (await stores(confirmedProposalId(event.id)) === null) {
          const checkNow = Date.now();

          if (checkNow >= startsAtMs) {
            const outcome = await this.expireUnconfirmedRaid(stores, http, context);

            if (outcome === "expired") return true;

            if (outcome === "skip") return false;
          } else {
            await this.ctx.storage.setAlarm(Math.min(checkNow + ROSTER_WAIT_MS, startsAtMs));

            return false;
          }
        }
      } else if (event.publishAt !== null && Date.parse(event.publishAt) > nowTime) {
        await this.ctx.storage.setAlarm(Math.min(Date.parse(event.publishAt), nowTime + 300_000));

        return false;
      }
    }

    const posted = { ...event, cardPosted: true };

    const shown = await this.effectiveRaidAttendance(posted, stores);

    const controlState = eventSignupOpen(shown, new Date().toISOString()) ? "open" : "closed";
    const controlsChanged = prior !== null && this.store.postRef("card-controls") !== controlState;
    const template = event.unofficial ? `member-${CARD_TEMPLATE_VERSION}` : String(CARD_TEMPLATE_VERSION);
    const templateStale = prior !== null && event.status === "published" && Date.now() < Date.parse(event.endsAt) && this.store.postRef("card-template") !== template;
    const missingCard = wasPosted && prior === null && event.status === "published";
    const unconfirmed = this.store.cardUnconfirmed(event.id) !== null;
    const needsCard = (this.store.needsDelivery(event) || controlsChanged || templateStale || missingCard) && (event.status === "published" || prior !== null);
    const checkNames = prior !== null && event.status === "published" && nowTime < Date.parse(event.endsAt) && (event.attendees.length > 0 || eventAwaitsRoster(shown));
    const characters = !unconfirmed && (needsCard || checkNames) ? await stores(readCardCharacters(shown)) : null;
    const fingerprint = characters ? await sha256Hex(JSON.stringify([...characters])) : null;
    const namesChanged = checkNames && fingerprint !== null && this.store.postRef("card-names") !== fingerprint;
    const counts = eventAwaitsRoster(shown);
    const away = !unconfirmed && counts && (needsCard || checkNames) ? await stores(awayNames(event.id, shown.attendees.map(attendee => attendee.memberId))) : [];
    const awayKey = away === null ? undefined : away.length === 0 ? null : await sha256Hex(JSON.stringify(away));
    const awayChanged = checkNames && counts && awayKey !== undefined && this.store.postRef("card-away") !== awayKey;
    let deliveredVersion: number | null = null;

    if (unconfirmed) {
      if (event.status === "cancelled") deliveredVersion = event.version;
    } else if (needsCard || namesChanged || awayChanged) {
      const quiet = this.store.postRef("quiet-first-post") !== null;
      const people = await stores(attendeeDetails(this.env, shown, http, characters));
      const full = await eventCard(withCharacterNames(this.withOrganizer(shown), people.names), this.env, people.icons, people.seats, away ?? []);
      const card = quiet ? quietCard(full) : full;

      if (this.store.read()?.version !== event.version) { await this.arm();

 return false; }

      let ref: string | null = prior;

      try { ref ??= await this.post(stores, http, `event:${event.id}:card`, event, quiet || wasPosted ? card : newRunAlert(card)); }
      catch (error) {
        if (!(error instanceof CardUnconfirmedError)) throw error;
        ref = null;
      }

      if (ref !== null) {
        const cardPath = `/channels/${event.channelId}/messages/${ref.split(":")[1]}`;

        try {
          await this.discord(stores, Effect.flatMap(Effect.try({ try: () => decodeJson(JSON.parse(JSON.stringify(card))), catch: toError }), body => adminDiscord(this.env, http, cardPath, "PATCH", body)));
        } catch (error) {
          if (!(error instanceof AdminHttpError) || error.status !== 404) throw error;
          this.store.applyCard(event.id, { type: "gone" });

          if (event.status === "published") {
            try { await this.post(stores, http, `event:${event.id}:card`, event, card); }
            catch (repost) { if (!(repost instanceof CardUnconfirmedError)) throw repost; }
          }
        }

        deliveredVersion = event.version;
        this.store.setPostRef("card-controls", controlState);
        this.store.setPostRef("card-template", template);

        if (fingerprint !== null) this.store.setPostRef("card-names", fingerprint);
        else this.store.forgetPostRef("card-names");

        if (awayKey === undefined || awayKey === null) this.store.forgetPostRef("card-away");
        else this.store.setPostRef("card-away", awayKey);
      }
    } else if (event.status === "cancelled" && prior === null) {
      deliveredVersion = event.version;
    }

    event = this.store.read();

    if (event === null) return false;

    if ((event.cardPosted === true) !== wasPosted || (event.cardUnconfirmed === true) !== wasUnconfirmed) await this.index(event, stores, http, context, { refreshLoot: true });

    if (this.store.cardUnconfirmed(event.id) !== null) await this.noteUnconfirmed(event, stores, http);
    const effective = await this.effectiveRaidAttendance(event, stores);

    await this.syncAttendance(effective, this.store.postRef(`event:${event.id}:card`), stores, http);
    await this.announceMove(event, stores, http);
    await this.finishCardMove(event.id, stores, http);

    if (deliveredVersion !== null) this.store.delivered(deliveredVersion);
    const now = Date.now();
    let next = Math.min(now + 300_000, ...[event.signupClosesAt ?? event.startsAt, event.endsAt].flatMap(value => Date.parse(value) > now ? [Date.parse(value)] : []));

    if (event.status === "published") {
      for (const minutes of event.reminderMinutes) {
        const due = Date.parse(event.startsAt) - minutes * 60_000;
        const key = `event:${event.id}:reminder:${event.startsAt}:${minutes}`;

        if (due > now) { next = Math.min(next, due); continue; }

        if (now >= Date.parse(event.startsAt) + 60_000 || this.store.postRef(key) !== null) continue;
        const destination = event.kind === "general" ? event.channelId : this.store.postRef("event-thread");

        if (destination === null) throw new Error("The run thread is not available for its reminder.");
        const initialEffective = await this.effectiveRaidAttendance(event, stores);
        const attendees = initialEffective.attendees.filter(attendee => attendee.status === "confirmed" && initialEffective.options.some(option => option.id === attendee.optionId && option.reminders));

        for (let offset = 0; offset < Math.max(1, attendees.length); offset += 50) {
          const batch = attendees.slice(offset, offset + 50);
          const part = `${key}:${offset}`;

          if (this.store.postRef(part) !== null) continue;
          const current = this.store.read();

          if (current?.status !== "published" || current.startsAt !== event.startsAt) return false;
          const currentEffective = await this.effectiveRaidAttendance(current, stores);
          const confirmed = new Set(currentEffective.attendees.flatMap(attendee => attendee.status === "confirmed" && currentEffective.options.some(option => option.id === attendee.optionId && option.reminders) ? [attendee.memberId] : []));
          const users = batch.flatMap(attendee => confirmed.has(attendee.memberId) ? [attendee.memberId] : []);

          await this.post(stores, http, part, event, { content: `${users.map(id => `<@${id}>`).join(" ")}\n${event.title} starts ${discordTime(event.startsAt, "R")}, at ${discordTime(event.startsAt, "t")} your time (${eventZoneTime(event.startsAt, event.timeZone, "time")}).`,
            embeds: event.reminderMessage === "" ? [] : [{ description: event.reminderMessage }], allowed_mentions: { parse: [], users } }, destination);
        }

        this.store.savePostRef(key, "complete");
        this.store.clearPostAttempt(`${key}:*`, "*");
      }
    }

    const latest = this.store.read();

    if (this.hasPendingSignupWork() || latest !== null && latest.status !== "draft" && latest.cardUnconfirmed !== true && this.store.needsDelivery(latest)) await this.arm();
    else if (latest?.status === "published" && now < Date.parse(event.endsAt)) await this.ctx.storage.setAlarm(next);

    return false;
  }

  private async pass(stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext): Promise<void> {
    const startedAt = Date.now();
    const effects = this.effects;

    const expiredCleanly = await this.flush(stores, http, context);
    await this.holdAlarm();

    if (this.hasPendingSignupWork() && this.store.deletion() === null) {
      const current = await this.ctx.storage.getAlarm();

      if (current === null || current > Date.now() + 1_000) await this.arm();
    }

    await this.settle(startedAt, effects, stores, expiredCleanly);
  }

  private async holdAlarm(): Promise<void> {
    const resume = Number(this.store.postRef("thread-members-resume") ?? 0);

    if (!resume) return;
    const current = await this.ctx.storage.getAlarm();
    const now = Date.now();

    if (current === null || current <= now || current > resume) await this.ctx.storage.setAlarm(Math.max(now, resume));
  }

  private async passes(stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext): Promise<void> {
    try {
      while (this.deliveryRun !== "idle") {
        await this.pass(stores, http, context);
        this.deliveryRun = stepDeliveryRun(this.deliveryRun, { type: "passDone" }) ?? "idle";
      }
    } catch (error) {
      try {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      } finally {
        this.deliveryRun = stepDeliveryRun(this.deliveryRun, { type: "passFailed" }) ?? "idle";
      }

      throw error;
    } finally {
      this.delivery = undefined;
    }
  }

  private joinDelivery(run: () => Promise<void>): Promise<void> {
    const next = stepDeliveryRun(this.deliveryRun, { type: "wake" });

    if (this.delivery !== undefined) {
      if (next !== null) this.deliveryRun = next;

      return this.delivery;
    }

    this.deliveryRun = next ?? "running";

    return run();
  }

  private wakeWith(stores: EventObjectRun, http: DiscordFetch, context: WaitUntilContext): Promise<void> {
    return this.joinDelivery(() => {
      this.delivery = this.passes(stores, http, context);

      return this.delivery;
    });
  }

  async wake(): Promise<void> {
    return this.joinDelivery(() => this.withCallStores((stores, http, context) => {
      this.delivery = this.passes(stores, http, context);

      return this.delivery;
    }));
  }

  override async alarm(): Promise<void> { await this.wake(); }
}
