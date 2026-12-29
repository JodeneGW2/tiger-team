import * as Effect from "effect/Effect";
import type { ProposalEdit } from "./capabilities/raid-officer.ts";
import { readRosterProposal } from "./domain/raid-commands.ts";
import type { NamedSeatInput, RaidRosterProposal } from "./stores/raid-store.ts";
import { gameNames } from "@tiger/core/game-name";
import { type D1Failed } from "./stores/d1.ts";
import { RaidStore, seatNameLookup } from "./stores/raid-store.ts";
import { RosterStore } from "./stores/roster-store.ts";

type ProposalEditStores = RaidStore | RosterStore;

export const pendingProposal = (
  raid: { readonly id: number; readonly status: string; readonly starts_at: string },
  now: string,
): Effect.Effect<RaidRosterProposal | null, D1Failed, ProposalEditStores> => {
  if (raid.status !== "planned" || Date.parse(raid.starts_at) <= Date.parse(now)) return Effect.succeed(null);

  return Effect.gen(function* () {
    const roster = yield* RosterStore;
    const id = yield* roster.readActiveDraftProposalId(raid.id, now);

    return id === null ? null : yield* readRosterProposal(id);
  });
};

export function proposalView(proposal: RaidRosterProposal) {
  return {
    id: proposal.id,
    expiresAt: proposal.expires_at,
    list: proposal.named ? "officer list" : "signups and crew defaults",
    seats: proposal.members.map(member => ({ ...gameNames(member.display_name, member.character_name), memberId: member.member_id, characterId: member.character_id, seat: member.seat_kind, role: member.role, group: member.raid_group ?? null, source: member.source })),
  };
}

export function editedSeats(pending: RaidRosterProposal, edit: ProposalEdit, retry: boolean): { readonly seats: readonly NamedSeatInput[] } | { readonly error: string } {
  const seats: NamedSeatInput[] = pending.members.map(member => ({ character: member.character_name, seat: member.seat_kind, role: member.role, group: member.raid_group ?? null }));

  if (retry) return { seats };
  const matches = seatNameLookup(pending.members)(edit.character);

  if (matches.length > 1) return { error: "That name matches more than one seat. Use the exact character name, including accents. Nothing was changed." };
  const at = matches[0] === undefined ? -1 : pending.members.indexOf(matches[0]);

  if (edit.change === "role") {
    const seat = seats[at];
    const { role } = edit;

    if (role === undefined) return { error: "A role change needs the new role. Nothing was changed." };

    if (seat === undefined) return { error: `${edit.character} has no seat in the pending proposal. Give a seated character's full name. Nothing was changed.` };

    if (seat.role === role) return { error: `${seat.character} already has that role in the pending proposal. Nothing was changed.` };
    seats[at] = { ...seat, role };
  } else if (at >= 0) {
    return { error: `${edit.character} already has a seat in the pending proposal. Nothing was changed.` };
  } else {
    seats.push(edit.role === undefined ? { character: edit.character, seat: "reserve" } : { character: edit.character, seat: "reserve", role: edit.role });
  }

  return { seats };
}
