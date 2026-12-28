import { guildLocalDate } from "./stores/guild-date.ts";
import * as Effect from "effect/Effect";
import { raidEventRole, eventHeld, eventSignupOpen, type GuildEvent } from "./events-domain.ts";
import { confirmedSeats, type SeatedAnswer } from "./events-roster.ts";
import type { EventNamespace } from "./events-object.ts";
import { D1Failed } from "./stores/d1.ts";
import { EventRaidStore, type RaidActiveCharacterRow } from "./stores/event-raid-store.ts";
import { EventRosterStore } from "./stores/event-roster-store.ts";

const UNOFFICIAL_REASON = "Made an unofficial group.";

export const UNCONFIRMED_ROSTER_CANCEL_REASON = "No roster was confirmed before the raid started.";

export interface RaidSyncHooks {
  readonly withdrawnAt?: (memberId: string) => string | null;
  readonly chose?: (memberId: string) => string | null;
  readonly decisionSeq?: (memberId: string) => number | null;
  readonly snapshotSeq?: number | null;
  readonly onlyWithdrawalFor?: string;
  readonly automaticDroppedAt?: (memberId: string) => string | null;
  readonly onAutomaticCleared?: (memberId: string, state: "in" | "late" | null) => void;
  readonly cancelReason?: string | undefined;
}

export interface RaidAnswer {
  readonly joinedAt: string;
  readonly automatic: boolean;
  readonly memberSeq: number | null;
}

export interface RaidMemberDecision {
  readonly outAt: string | null;
  readonly hasPlace: boolean;
  readonly rosterOmittedAt: string | null;
  readonly awayAt: string | null;
  readonly awayDecidedAt: string | null;
  readonly decisionSeq: number | null;
}

function parseTimestampMs(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);

  return Number.isFinite(parsed) ? parsed : null;
}

export function supersededRaidAnswer(answer: RaidAnswer, decision: RaidMemberDecision): boolean {
  const joined = Date.parse(answer.joinedAt);
  const awayMs = parseTimestampMs(decision.awayAt);

  if (awayMs !== null && (answer.automatic || joined <= awayMs)) return true;

  const awayDecidedMs = parseTimestampMs(decision.awayDecidedAt);

  if (awayDecidedMs !== null && joined <= awayDecidedMs) return true;

  const omittedMs = parseTimestampMs(decision.rosterOmittedAt);

  if (omittedMs !== null && (answer.automatic || joined <= omittedMs)) return true;

  const outMs = parseTimestampMs(decision.outAt);

  if (outMs === null) return false;

  if (answer.automatic) return true;

  const outFenced = decision.decisionSeq !== null
    && answer.memberSeq !== null
    && answer.memberSeq > decision.decisionSeq
    && joined >= outMs;

  return !outFenced && joined <= outMs;
}

export function signupCharacter(characters: readonly RaidActiveCharacterRow[], savedId: number | null, role: string): number | null {
  const fits = characters.filter(character => raidEventRole(character.role) === role);

  return (fits.find(character => character.id === savedId) ?? fits.find(character => character.is_main === 1) ?? fits[0]
    ?? characters.find(character => character.is_main === 1) ?? characters[0])?.id ?? null;
}

function readGuildDate(startsAt: string, operation: string) {
  return Effect.try({
    try: () => guildLocalDate(startsAt),
    catch: cause => new D1Failed({ operation, cause }),
  });
}

function raidVersionStale(raidId: number, version: number): Effect.Effect<boolean, D1Failed, EventRaidStore> {
  return Effect.flatMap(EventRaidStore, store => store.readRaidVersion(raidId)).pipe(
    Effect.map(row => row === null || row.event_version !== version),
  );
}

export function syncRaidRecord(
  event: GuildEvent,
  now: string,
  automatic?: (id: string) => boolean,
  hooks?: RaidSyncHooks,
): Effect.Effect<boolean, D1Failed, EventRaidStore> {
  if (event.kind !== "raid" || event.status === "draft") return Effect.succeed(true);

  return Effect.gen(function*() {
    const store = yield* EventRaidStore;

    if (event.unofficial) {
      const cancelledRaid = yield* store.cancelUnofficialRaid(now, UNOFFICIAL_REASON, event.version, event.id);

      if (cancelledRaid) return true;
      const row = yield* store.readRaidVersionByEvent(event.id);

      return row === null || row.event_version === null || row.event_version <= event.version;
    }

    const cancelled = event.status === "cancelled" ? 1 : 0;
    const cancelReason = hooks?.cancelReason ?? "Cancelled in the events app.";
    const heldUntil = eventHeld(event) ? event.publishAt ?? event.updatedAt : null;
    const title = event.title.slice(0, 100);
    const capacity = event.capacity ?? 0;

    yield* store.insertRaidIgnore({
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      title,
      capacity,
      optional: event.optional ? 1 : 0,
      status: cancelled === 1 ? "cancelled" : "planned",
      eventId: event.id,
      now,
      cancelledAt: cancelled === 1 ? now : null,
      cancelReason: cancelled === 1 ? cancelReason : null,
      heldUntil,
      signupClosesAt: event.signupClosesAt,
    });

    if (cancelled === 0) {
      yield* store.restoreUnofficialRaid(event.id, UNOFFICIAL_REASON, event.version);
      yield* store.restoreExpiredRaid(event.id, UNCONFIRMED_ROSTER_CANCEL_REASON, event.version);
    }

    const updated = yield* store.updateRaidFromEvent({
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      title,
      capacity,
      version: event.version,
      heldUntil,
      signupClosesAt: event.signupClosesAt,
      optionalFlag: event.optional === undefined ? null : 1,
      now,
      optionalValue: event.optional ? 1 : 0,
      cancelled,
      cancelReason,
      eventId: event.id,
    });

    if (!updated) return false;
    const raidId = yield* store.readRaidIdByEvent(event.id);

    if (raidId === null) return false;
    const localDate = yield* readGuildDate(event.startsAt, "event-raid.syncRaidRecord");
    const memberIds = JSON.stringify(event.attendees.map(attendee => attendee.memberId));
    const saved = yield* store.listRaidSignups(raidId);
    const members = new Set((yield* store.listActiveMembers(memberIds)).map(row => row.id));
    const characters = yield* store.listActiveCharacters(memberIds);

    for (const attendee of event.attendees) {
      const place = `${attendee.optionId}:${attendee.status}`;
      const row = saved.find(item => item.member_id === attendee.memberId);
      const isAuto = automatic?.(attendee.memberId) === true;
      const explicit = !isAuto;
      const choseRef = hooks?.chose?.(attendee.memberId);
      const hasExplicitConsent = !isAuto && (choseRef !== undefined ? (choseRef !== null && !choseRef.startsWith("out:")) : automatic !== undefined);
      const memberSeq = hooks?.decisionSeq?.(attendee.memberId) ?? null;
      const fenceSeq = memberSeq ?? hooks?.snapshotSeq ?? null;
      const joinedMs = Date.parse(attendee.joinedAt);
      const rowOut = row !== undefined && row.state === "out";
      const rowUpdatedMs = row === undefined ? Number.NaN : Date.parse(row.updated_at);

      const newerSeq = memberSeq !== null && row !== undefined && row.event_decision_seq !== null
        && memberSeq > row.event_decision_seq && joinedMs >= rowUpdatedMs;

      const canRejoin = explicit && rowOut && (joinedMs > rowUpdatedMs || newerSeq);

      if (rowOut && !canRejoin) continue;

      if (row?.event_place === place && !canRejoin) {
        if (memberSeq !== null && (row.event_decision_seq === null || row.event_decision_seq < memberSeq)) {
          const bumped = yield* store.bumpSignupDecisionSeq({
            memberSeq,
            raidId,
            memberId: attendee.memberId,
            eventVersion: event.version,
            localDate,
            joinedAt: attendee.joinedAt,
            explicit,
          });

          if (!bumped && (yield* raidVersionStale(raidId, event.version))) return false;
        }

        if (isAuto) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "pending", decisionSeq: null, source: "auto_seat", updatedAt: now, eventVersion: event.version });
        } else if (hasExplicitConsent) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "confirmed", decisionSeq: memberSeq, source: "event", updatedAt: attendee.joinedAt, eventVersion: event.version });
        }

        continue;
      }

      if (!members.has(attendee.memberId)) {
        const departed = yield* store.upsertDepartedSignup({
          now,
          place,
          memberId: attendee.memberId,
          raidId,
          eventVersion: event.version,
          localDate,
          joinedAt: attendee.joinedAt,
          explicit,
        });

        if (!departed && (yield* raidVersionStale(raidId, event.version))) return false;
        continue;
      }

      const keepLate = row?.state === "late" && attendee.seat === "main" && attendee.status === "confirmed";

      if (row !== undefined && !rowOut && (row.event_place === null || keepLate)) {
        const placed = yield* store.placeExistingSignup({
          place,
          memberSeq,
          raidId,
          memberId: attendee.memberId,
          fenceSeq,
          eventVersion: event.version,
          localDate,
          joinedAt: attendee.joinedAt,
          explicit,
        });

        if (!placed && (yield* raidVersionStale(raidId, event.version))) return false;

        if (isAuto) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "pending", decisionSeq: null, source: "auto_seat", updatedAt: now, eventVersion: event.version });
        } else if (hasExplicitConsent) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "confirmed", decisionSeq: memberSeq, source: "event", updatedAt: attendee.joinedAt, eventVersion: event.version });
        }

        continue;
      }

      const character = row?.assigned_role && raidEventRole(row.assigned_role) === attendee.optionId
        ? row.character_id
        : signupCharacter(characters.filter(item => item.member_id === attendee.memberId), row?.character_id ?? null, attendee.optionId);

      const savedSignup = yield* store.upsertAttendeeSignup({
        memberId: attendee.memberId,
        characterId: character,
        state: attendee.status === "confirmed" ? "in" : "reserve",
        now,
        place,
        joinedAt: attendee.joinedAt,
        explicit,
        memberSeq,
        fenceSeq,
        raidId,
        eventVersion: event.version,
        localDate,
      });

      if (!savedSignup && (yield* raidVersionStale(raidId, event.version))) return false;

      if (savedSignup) {
        if (isAuto) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "pending", decisionSeq: null, source: "auto_seat", updatedAt: now, eventVersion: event.version });
        } else if (hasExplicitConsent) {
          yield* store.upsertMemberResponse({ raidId, memberId: attendee.memberId, state: "confirmed", decisionSeq: memberSeq, source: "event", updatedAt: attendee.joinedAt, eventVersion: event.version });
        }
      }
    }

    for (const row of saved) {
      if (event.attendees.some(attendee => attendee.memberId === row.member_id)) continue;
      const isAutomatic = automatic?.(row.member_id) === true;

      if (event.optional === true && isAutomatic) {
        const cutoff = hooks?.automaticDroppedAt?.(row.member_id) ?? event.updatedAt;

        if (row.state === "out" || Date.parse(row.updated_at) > Date.parse(cutoff)) {
          const eventPlace = row.event_place;

          if (eventPlace !== null) {
            const releasedPlace = yield* store.releaseSignupPlace(raidId, row.member_id, eventPlace, event.version);

            if (!releasedPlace && (yield* raidVersionStale(raidId, event.version))) return false;
          }

          hooks?.onAutomaticCleared?.(row.member_id, null);
          continue;
        }

        const cleared = yield* store.deleteAutomaticSignup(raidId, row.member_id, row.updated_at, cutoff, event.version, now);

        if (cleared) {
          hooks?.onAutomaticCleared?.(row.member_id, row.state === "in" || row.state === "late" ? row.state : null);
        } else if (yield* raidVersionStale(raidId, event.version)) return false;

        continue;
      }

      const eventPlace = row.event_place;

      if (eventPlace === null) continue;

      if (isAutomatic || row.state === "out" && row.roster_omitted_at === null) {
        const releasedPlace = yield* store.releaseSignupPlace(raidId, row.member_id, eventPlace, event.version);

        if (!releasedPlace && (yield* raidVersionStale(raidId, event.version))) return false;
        continue;
      }

      if (hooks?.onlyWithdrawalFor !== undefined && hooks.onlyWithdrawalFor !== row.member_id) continue;
      const at = hooks?.withdrawnAt?.(row.member_id) ?? now;
      const memberSeq = hooks?.decisionSeq?.(row.member_id) ?? null;
      const fenceSeq = memberSeq ?? hooks?.snapshotSeq ?? null;

      const withdrawn = yield* store.withdrawSignup(at, memberSeq, raidId, row.member_id, row.updated_at, eventPlace, fenceSeq, event.version);

      if (!withdrawn && (yield* raidVersionStale(raidId, event.version))) return false;

      if (withdrawn) {
        yield* store.upsertMemberResponse({ raidId, memberId: row.member_id, state: "away", decisionSeq: memberSeq, source: "event", updatedAt: at, eventVersion: event.version });
      }
    }

    return true;
  });
}

export function raidMemberDecisions(
  eventId: string,
  startsAt: string,
  memberIds: readonly string[],
  now: string,
): Effect.Effect<ReadonlyMap<string, RaidMemberDecision>, D1Failed, EventRaidStore> {
  const result = new Map<string, RaidMemberDecision>();

  if (memberIds.length === 0) return Effect.succeed(result);

  const ids = JSON.stringify(memberIds);

  return Effect.gen(function*() {
    const startMs = Date.parse(startsAt);
    const beforeStart = (at: string): boolean => Number.isFinite(startMs) && Date.parse(at) < startMs;
    const localDate = yield* readGuildDate(startsAt, "event-raid.raidMemberDecisions");
    const store = yield* EventRaidStore;
    const outRows = yield* store.listRaidOutSignups(eventId, now, ids);

    for (const row of outRows) {
      if (!beforeStart(row.out_at)) continue;
      const omitted = row.roster_omitted_at !== null && row.roster_omitted_at === row.out_at;

      result.set(row.member_id, {
        outAt: omitted ? null : row.out_at,
        hasPlace: row.event_place !== null,
        rosterOmittedAt: omitted ? row.roster_omitted_at : null,
        awayAt: null,
        awayDecidedAt: null,
        decisionSeq: row.event_decision_seq,
      });
    }

    const awayRows = yield* store.listActiveAbsences(localDate, ids);

    for (const row of awayRows) {
      if (!beforeStart(row.away_at)) continue;
      const prior = result.get(row.member_id);

      result.set(row.member_id, {
        outAt: prior?.outAt ?? null,
        hasPlace: prior?.hasPlace ?? false,
        rosterOmittedAt: prior?.rosterOmittedAt ?? null,
        awayAt: row.away_at,
        awayDecidedAt: prior?.awayDecidedAt ?? null,
        decisionSeq: prior?.decisionSeq ?? null,
      });
    }

    const decisionRows = yield* store.listRaidAwayDecisions(eventId, now, ids);

    for (const row of decisionRows) {
      if (!beforeStart(row.decided_at)) continue;
      const prior = result.get(row.member_id);

      result.set(row.member_id, {
        outAt: prior?.outAt ?? null,
        hasPlace: prior?.hasPlace ?? false,
        rosterOmittedAt: prior?.rosterOmittedAt ?? null,
        awayAt: prior?.awayAt ?? null,
        awayDecidedAt: row.decided_at,
        decisionSeq: prior?.decisionSeq ?? null,
      });
    }

    return result;
  });
}

export function restoreClearedAutomaticSeats(
  event: GuildEvent,
  now: string,
  seats: readonly { readonly memberId: string; readonly state: "in" | "late" }[],
): Effect.Effect<void, D1Failed, EventRaidStore> {
  if (seats.length === 0 || event.kind !== "raid" || event.unofficial || event.optional === true) return Effect.void;

  return Effect.gen(function*() {
    const localDate = yield* readGuildDate(event.startsAt, "event-raid.restoreClearedAutomaticSeats");
    const store = yield* EventRaidStore;

    for (const { memberId, state } of seats) {
      yield* store.restoreAutomaticSeat(state, now, memberId, event.id, localDate);
    }
  });
}

export function defaultRaiders(
  event: GuildEvent,
  now: string,
  automatic: readonly SeatedAnswer[],
): Effect.Effect<readonly { member_id: string; display_name: string; role: string; automatic: boolean }[], D1Failed, EventRosterStore> {
  if (event.kind !== "raid" || event.unofficial || event.optional || !eventSignupOpen(event, now)) return Effect.succeed([]);

  return confirmedSeats(event.id, event.startsAt, automatic).pipe(
    Effect.map(seats => seats.map(seat => ({ ...seat, automatic: true }))),
  );
}

export function convertedSeats(
  event: GuildEvent,
  now: string,
  memberIds: readonly string[],
): Effect.Effect<readonly { member_id: string; display_name: string; role: string }[], D1Failed, EventRaidStore> {
  if (!event.unofficial || memberIds.length === 0) return Effect.succeed([]);

  const ids = JSON.stringify(memberIds);

  return Effect.gen(function*() {
    const localDate = yield* readGuildDate(event.startsAt, "event-raid.convertedSeats");
    const store = yield* EventRaidStore;

    return yield* store.listConvertedSeats(event.id, UNOFFICIAL_REASON, event.startsAt, now, ids, localDate);
  });
}

export function raidEventId(raidId: number): Effect.Effect<string | null, D1Failed, EventRaidStore> {
  return Effect.flatMap(EventRaidStore, store => store.readRaidEventId(raidId));
}

export function moveOptionalRaidCards(
  objects: EventNamespace,
  fromChannelId: string | undefined,
  toChannelId: string | undefined,
  now: string,
): Effect.Effect<void, D1Failed, EventRaidStore> {
  if (fromChannelId === undefined || toChannelId === undefined || fromChannelId === toChannelId) return Effect.void;

  return Effect.gen(function*() {
    const store = yield* EventRaidStore;
    yield* store.moveOptionalSeriesChannel(toChannelId, now, fromChannelId);
    yield* moveCardsOf(objects, fromChannelId, toChannelId, now, true);
  });
}

export function moveScheduledRaidCards(
  objects: EventNamespace,
  fromChannelId: string | undefined,
  toChannelId: string | undefined,
  now: string,
): Effect.Effect<void, D1Failed, EventRaidStore> {
  if (fromChannelId === undefined || toChannelId === undefined || fromChannelId === toChannelId) return Effect.void;

  return moveCardsOf(objects, fromChannelId, toChannelId, now, false);
}

function moveCardsOf(
  objects: EventNamespace,
  fromChannelId: string,
  toChannelId: string,
  now: string,
  optional: boolean,
): Effect.Effect<void, D1Failed, EventRaidStore> {
  return Effect.gen(function*() {
    const store = yield* EventRaidStore;
    const events = yield* store.listMovableRaidEvents(fromChannelId, now, optional);

    for (const { id } of events) {
      const outcome = yield* Effect.tryPromise({
        try: () => Promise.resolve(objects.getByName(id).moveCard?.(toChannelId, now)),
        catch: cause => cause,
      }).pipe(
        Effect.match({
          onSuccess: moved => ({ ok: true as const, moved }),
          onFailure: () => ({ ok: false as const }),
        }),
      );

      if (outcome.ok) {
        console.info(JSON.stringify({ event: "raid_card_move", outcome: outcome.moved === undefined || "error" in outcome.moved ? "skipped" : "moved", eventId: id }));
      } else {
        console.warn(JSON.stringify({ event: "raid_card_move", outcome: "retry_pending", eventId: id }));
      }
    }
  });
}
