import * as Effect from "effect/Effect";
import { eventAwaitsRoster, eventHeld, eventSignupOpen, raidEventRole, type GuildEvent, type RosterSeat } from "./events-domain.ts";
import { convertedSeats, defaultRaiders, restoreClearedAutomaticSeats } from "./events-raid-record.ts";
import { rosterSeats } from "./events-roster.ts";
import type { EventStore } from "./events-store.ts";
import { EventRaidStore } from "./stores/event-raid-store.ts";

export type SeatStore = Pick<EventStore, "read" | "deletion" | "postRef" | "postRefs" | "forgetPostRef" | "savePostRef" | "setPostRef" | "signup" | "seat" | "memberDecisionSeq">;

export interface SeatHost {
  readonly store: SeatStore;
  readonly arm: Effect.Effect<void>;
}

const superseded = (store: SeatStore, version: number): boolean => store.read()?.version !== version || store.deletion() !== null;

export const seededRaid = (event: GuildEvent) => event.kind !== "raid" || event.unofficial || event.optional !== undefined
  ? Effect.succeed(event)
  : Effect.map(Effect.flatMap(EventRaidStore, store => store.readRaidOptionalByEvent(event.id)), optional => ({ ...event, optional }));

export const applySeats = Effect.fnUntraced(function*(store: SeatStore, now: string) {
  const raw = store.read();

  if (raw === null) return false;
  const event = yield* seededRaid(raw);

  const canSeat = eventSignupOpen(event, now)
    || event.kind === "raid" && !event.unofficial && event.status === "published" && !eventHeld(event) && Date.parse(now) < Date.parse(event.startsAt);

  if (!canSeat) return false;

  const seated = event.attendees.map(attendee => ({
    memberId: attendee.memberId,
    joinedAt: attendee.joinedAt,
    explicit: store.postRef(`auto:${attendee.memberId}`) === null,
    memberSeq: store.memberDecisionSeq(attendee.memberId),
  }));

  const seats = eventAwaitsRoster(event) ? yield* rosterSeats(event.id, event.startsAt, seated) : new Map<string, RosterSeat>();

  if (superseded(store, raw.version)) return false;

  return "event" in store.seat(seats, now, { optional: event.optional }) && store.read()?.version !== raw.version;
});

const restoreConverted = Effect.fnUntraced(function*({ store, arm }: SeatHost, raw: GuildEvent, now: string) {
  const lost = store.postRefs("auto:").filter(({ job_key: key, result_ref: ref }) => !ref.startsWith("dropped:")
    && !raw.attendees.some(attendee => attendee.memberId === key.slice("auto:".length)) && store.postRef(`chose:${key.slice("auto:".length)}`) === null);

  if (lost.length === 0) return false;
  const seats = yield* convertedSeats(raw, now, lost.map(({ job_key: key }) => key.slice("auto:".length)));

  if (superseded(store, raw.version)) return false;
  let changed = false;

  for (const seat of seats) {
    if (store.postRef(`auto:${seat.member_id}`) === null || store.postRef(`chose:${seat.member_id}`) !== null) continue;

    if ("event" in store.signup(seat.member_id, seat.display_name, seat.role, now, [])) changed = true;
  }

  if (changed) yield* arm;

  return changed;
});

export const seatDefaults = Effect.fnUntraced(function*(host: SeatHost) {
  const { store, arm } = host;
  const raw = store.read();
  const now = new Date().toISOString();

  if (raw === null || raw.kind !== "raid") return false;
  const event = yield* seededRaid(raw);

  if (!eventSignupOpen(event, now)) return false;

  if (event.unofficial) return yield* restoreConverted(host, event, now);

  if (eventAwaitsRoster(event)) {
    const pending = store.postRefs("auto-restore:").flatMap(entry => {
      const memberId = entry.job_key.slice("auto-restore:".length);

      if (store.postRef(`chose:${memberId}`) !== null || event.attendees.some(attendee => attendee.memberId === memberId)) return [];

      return entry.result_ref === "in" || entry.result_ref === "late" ? [{ memberId, state: entry.result_ref } as const] : [];
    });

    if (pending.length > 0) {
      yield* restoreClearedAutomaticSeats(event, now, pending);

      if (superseded(store, raw.version)) return false;

      for (const { memberId } of pending) store.forgetPostRef(`auto-restore:${memberId}`);
    }
  }

  const automatic = event.attendees
    .filter(({ memberId }) => store.postRef(`auto:${memberId}`) !== null)
    .map(attendee => ({
      memberId: attendee.memberId,
      joinedAt: attendee.joinedAt,
      explicit: false,
      memberSeq: store.memberDecisionSeq(attendee.memberId),
    }));

  const candidates = yield* defaultRaiders(event, now, automatic);

  if (superseded(store, raw.version)) return false;
  const eligible = new Set(candidates.map(candidate => candidate.member_id));
  let changed = false;

  for (const { memberId: id } of automatic) {
    if (eligible.has(id) || store.postRef(`auto:${id}`) === null) continue;

    if ("event" in store.signup(id, "", null, now, [], undefined, { optional: event.optional })) {
      if (event.optional === true) store.setPostRef(`auto:${id}`, `dropped:${now}`);
      changed = true;
    }
  }

  for (const raider of candidates) {
    const id = raider.member_id;

    if (event.attendees.some(attendee => attendee.memberId === id) || store.postRef(`chose:${id}`) !== null) continue;

    if ("event" in store.signup(id, raider.display_name, raidEventRole(raider.role), now, [], undefined, { optional: event.optional })) {
      if (raider.automatic) store.savePostRef(`auto:${id}`, "1");
      changed = true;
    }
  }

  if (changed) yield* applySeats(store, now);

  if (changed) yield* arm;

  return changed;
});
