import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import type { RosterSeat } from "./events-domain.ts";
import { type D1Failed } from "./stores/d1.ts";
import { EventRosterStore } from "./stores/event-roster-store.ts";
import { recoverEffectWith } from "./background-failures.ts";

export interface SeatedAnswer {
  readonly memberId: string;
  readonly joinedAt: string;
  readonly explicit: boolean;
  readonly memberSeq?: number | null | undefined;
}

export function confirmedProposalId(eventId: string): Effect.Effect<string | null, D1Failed, EventRosterStore> {
  return Effect.flatMap(EventRosterStore, store => store.readConfirmedProposalId(eventId));
}

export function confirmedSeats(
  eventId: string,
  startsAt: string,
  seated: readonly SeatedAnswer[],
): Effect.Effect<readonly { member_id: string; display_name: string; role: string }[], D1Failed, EventRosterStore> {
  return Effect.gen(function*() {
    const proposal = yield* confirmedProposalId(eventId);

    if (proposal === null) return [];
    const localDate = Temporal.Instant.from(startsAt).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

    const answers = JSON.stringify(Object.fromEntries(seated.map(answer => [answer.memberId, {
      joinedAt: answer.joinedAt,
      explicit: answer.explicit ? 1 : 0,
      memberSeq: answer.memberSeq ?? null,
    }])));

    const store = yield* EventRosterStore;

    return yield* store.listConfirmedMainSeats(proposal, answers, eventId, localDate);
  });
}

export function rosterSeats(
  eventId: string,
  startsAt: string,
  attending: readonly SeatedAnswer[],
): Effect.Effect<ReadonlyMap<string, RosterSeat>, D1Failed, EventRosterStore> {
  return Effect.gen(function*() {
    const proposal = yield* confirmedProposalId(eventId);
    const seats = new Map<string, RosterSeat>();

    if (proposal === null) return seats;
    const store = yield* EventRosterStore;
    const reserves = yield* store.listConfirmedReserveSeats(proposal);

    for (const { member_id, role } of reserves) seats.set(member_id, { kind: "reserve", role });

    for (const seat of yield* confirmedSeats(eventId, startsAt, attending)) seats.set(seat.member_id, { kind: "main", role: seat.role });

    return seats;
  });
}

export function awayNames(
  eventId: string,
  shown: readonly string[],
): Effect.Effect<readonly string[] | null, never, EventRosterStore> {
  return Effect.gen(function*() {
    const store = yield* EventRosterStore;
    const rows = yield* store.listAwayNames(eventId, JSON.stringify(shown));

    return [...new Set(rows.flatMap(row => row.name === null ? [] : [row.name]))].sort();
  }).pipe(program => recoverEffectWith("events_roster_recovery", "list_away_names", () => null, program));
}

export function omittedMembers(eventId: string): Effect.Effect<ReadonlyMap<string, string>, D1Failed, EventRosterStore> {
  return Effect.flatMap(EventRosterStore, store => store.listOmittedMembers(eventId)).pipe(
    Effect.map(rows => new Map(rows.map(row => [row.member_id, row.omitted_at]))),
  );
}
