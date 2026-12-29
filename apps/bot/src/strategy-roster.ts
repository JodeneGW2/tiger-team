import { sha256Hex } from "@tiger/core/crypto";
import * as Effect from "effect/Effect";
import { Temporal } from "@js-temporal/polyfill";
import { foldName } from "@tiger/core/name-fold";
import type { StrategyBody } from "@tiger/core/boss-strategy";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { readConfirmedProposalId } from "./domain/raid-commands.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { RaidStore } from "./stores/raid-store.ts";
import { StrategyAccessStore, type StrategySeatRow } from "./stores/strategy-access-store.ts";
import { given } from "./capabilities/given.ts";
import type { RosterView } from "./capabilities/boss-strategy.ts";
import type { StrategyNames } from "./strategy-names.ts";

export type SeatGap = "left" | "withdrawn" | "absent" | "changed";

export interface StrategySeat {
  readonly character: string;
  readonly class: string;
  readonly spec: string;
  readonly role: string;
  readonly gap: SeatGap | undefined;
}

export interface StrategyRaid {
  readonly id: number;
  readonly instance: string;
  readonly title: string;
  readonly startsAt: string;
}

export type StrategyRoster =
  | { readonly outcome: "no_raid" }
  | { readonly outcome: "unconfirmed"; readonly raid: StrategyRaid }
  | { readonly outcome: "confirmed"; readonly raid: StrategyRaid; readonly proposalId: string; readonly ref: string; readonly seats: readonly StrategySeat[] };

export type StrategyRosterStores = RaidStore | StrategyAccessStore;

async function digest(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 12);
}

export const readStrategyRoster = (raidId: number): Effect.Effect<StrategyRoster, D1Failed, StrategyRosterStores> =>
  Effect.gen(function* () {
    const access = yield* StrategyAccessStore;
    const found = yield* access.readActiveRaid(raidId);

    if (found === null) return { outcome: "no_raid" };
    const raid: StrategyRaid = { id: found.id, instance: found.instance, title: found.title, startsAt: found.starts_at };
    const proposalId = yield* readConfirmedProposalId(raidId);

    if (proposalId === null) return { outcome: "unconfirmed", raid };
    const from = Temporal.Instant.from(found.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
    const to = Temporal.Instant.from(found.ends_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

    const rows = yield* access.listConfirmedMainSeats(proposalId);
    const away = yield* access.listAbsentMemberIds(from, to);
    const absent = new Set(away);

    const gapOf = (row: StrategySeatRow): SeatGap | undefined => {
      if (row.left_at !== null) return "left";

      if (row.signup_state === "out") return "withdrawn";

      if ((row.signup_state !== "in" && row.signup_state !== "late") || row.signup_character_id !== row.seat_character_id) return "changed";

      return absent.has(row.member_id) ? "absent" : undefined;
    };

    const seats = rows.map((row): StrategySeat => ({ character: row.character, class: row.class, spec: row.spec, role: row.role, gap: gapOf(row) }));

    const ref = yield* tryD1("strategy-roster.digest", () => digest(JSON.stringify([raid, proposalId, rows.map((row, index) => [row.member_id, seats[index]])])));

    return { outcome: "confirmed", raid, proposalId, ref, seats };
  });

export function ownersOf(text: string): string[] {
  return text.split(/\s*(?:,|&|\band\b)\s*/iu).filter(name => name !== "");
}

function seatOwners(seats: readonly StrategySeat[], names: StrategyNames): ReadonlyMap<string, StrategySeat> {
  return new Map(seats.map(seat => [foldName(names.shorten(seat.character)), seat] as const));
}

export function rosterView(roster: Exclude<StrategyRoster, { readonly outcome: "no_raid" }>, names: StrategyNames): RosterView {
  const { raid } = roster;

  if (roster.outcome === "unconfirmed") return { raid, confirmed: false, note: "This raid has no confirmed roster. Draft by role now. Use the groups the fight needs. Omit rosterRef and leave player cooldowns empty. Do not guess players from signups." };

  return {
    raid,
    confirmed: true,
    reference: roster.ref,
    note: "The seats of the confirmed roster, reserves left out. Use owner as the name of a cooldown owner. A seat with a gap cannot raid. Pass reference with raid to draft_boss_strategy.",
    seats: roster.seats.map(({ gap, ...seat }) => ({ ...seat, ...given({ gap }), owner: names.shorten(seat.character) })),
  };
}

export interface SeatCheck {
  readonly unseated: string[];
  readonly seated: string[];
}

export function unseatedCooldownOwners(content: StrategyBody, seats: readonly StrategySeat[], names: StrategyNames): SeatCheck {
  const seated = seatOwners(seats, names);
  const owners = [...new Set(content.cooldowns.flatMap(cooldown => ownersOf(cooldown.player)))];

  return { unseated: owners.filter(owner => !seated.has(foldName(owner))), seated: [...seated.values()].map(seat => names.shorten(seat.character)) };
}

export function seatClassOf(seats: readonly StrategySeat[], names: StrategyNames): (owner: string) => string | undefined {
  const seated = seatOwners(seats, names);

  return owner => seated.get(foldName(owner))?.class.toLowerCase();
}

export function rosterWarnings(content: StrategyBody, seats: readonly StrategySeat[], names: StrategyNames): string[] {
  const seated = seatOwners(seats, names);

  const named = [...new Set([...content.cooldowns.flatMap(cooldown => ownersOf(cooldown.player)), ...content.phases.flatMap(phase => phase.lines.flatMap(line => {
    const colon = line.indexOf(":");

    return colon < 1 ? [] : ownersOf(line.slice(0, colon));
  }))])];


  const benched = named.filter(owner => !seated.has(foldName(owner)) && names.owners.has(foldName(owner)));

  const gaps = named.flatMap(owner => {
    const gap = seated.get(foldName(owner))?.gap;

    return gap === undefined ? [] : [`${owner} (${gap})`];
  });

  const warnings: string[] = [];

  if (benched.length > 0) warnings.push(`These names in the lines are characters of the guild who are not seated in the confirmed roster of this raid: ${benched.join(", ")}. Use the seated characters, or cut the line.`);

  if (gaps.length > 0) warnings.push(`These seated characters cannot raid now: ${gaps.join(", ")}. Give their parts to a seated character who can raid.`);

  return warnings;
}
