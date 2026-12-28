import { SEAT_ROLES, isSeatRole, type SeatRole } from "@tiger/core/seat-board";
import { CREWS, CREW_NAMES, CREW_TARGETS, holdsRaidSeat, type CrewSlug } from "@tiger/core/crews";
import { armoryUrl, classIconPath } from "./live-roster.ts";
import type { PublicRoster } from "@tiger/core/public-roster";

type Member = PublicRoster["characters"][number];

export interface CrewMember {
  name: string;
  className: string;
  icon: string | null;
  armory: string;
  label: string;
  seat: boolean;
  duty: string;
}

export interface CrewSide {
  members: CrewMember[];
  filled: number;
  target: number;
  open: number;
  href: string;
}

export interface CrewSeam {
  crews: { slug: CrewSlug; name: string; count: number; needs: string }[];
  rows: { role: SeatRole; label: string; onyx: CrewSide; amber: CrewSide }[];
  unassigned: CrewMember[];
  count: number;
  placed: boolean;
}

export const CREW_COPY_KEYS = [
  "team.crews.intro", "team.crews.count", "team.crews.forming", "team.crews.needs", "team.crews.filled",
  "team.crews.row.tank", "team.crews.row.healer", "team.crews.row.melee", "team.crews.row.ranged",
  "team.crews.need.tank", "team.crews.need.healer", "team.crews.need.melee", "team.crews.need.ranged",
  "team.crews.seats", "team.crews.open_seat", "team.crews.member", "team.crews.member.rank", "team.crews.armory", "team.crews.more", "team.crews.view.unassigned",
] as const;

type CrewCopyKey = typeof CREW_COPY_KEYS[number];

export type CrewCopy = Readonly<Partial<Record<CrewCopyKey, string>>>;

export function crewCopy(deck: ReadonlyMap<string, string>): CrewCopy {
  return Object.fromEntries(CREW_COPY_KEYS.map(key => [key, deck.get(key) ?? ""]));
}

export function say(copy: CrewCopy, key: CrewCopyKey, values: Readonly<Record<string, string | number>> = {}): string {
  const entry = copy[key] ?? "";
  const forms = entry.split("|").map(form => form.trim());
  const form = forms.length > 1 ? forms[values["count"] === 1 ? 0 : 1] ?? "" : entry;

  return form.replace(/\{(\w+)\}/gu, (whole, name: string) => String(values[name] ?? whole));
}

const paths: Record<SeatRole, string> = { tank: "tank", healer: "healer", melee: "melee-dps", ranged: "ranged-dps" };

function memberView(member: Member, copy: CrewCopy): CrewMember {
  const name = member.display_name || `${member.first_name} ${member.last_name}`;
  const className = member.class.charAt(0).toUpperCase() + member.class.slice(1);

  const seat = holdsRaidSeat(member.rank);
  const crew = member.crew ? CREW_NAMES[member.crew] : say(copy, "team.crews.view.unassigned");
  const label = say(copy, seat ? "team.crews.member" : "team.crews.member.rank", { name, class: className, crew, rank: member.rank });

  return { name, className, icon: classIconPath(member.class), armory: armoryUrl(member.first_name, member.last_name), seat, duty: (member.duties ?? []).join(" · "), label };
}

export function crewSideEntries(side: CrewSide, placed: boolean): readonly (CrewMember | null)[] {
  return [
    ...side.members.filter(member => member.seat),
    ...(placed ? Array.from({ length: side.open }, () => null) : []),
    ...side.members.filter(member => !member.seat),
  ];
}

export function crewSeam(roster: PublicRoster, copy: CrewCopy): CrewSeam {
  const side = (slug: CrewSlug, role: SeatRole): CrewSide => {
    const members = roster.characters.filter(member => member.crew === slug && member.role.toLowerCase() === role).map(member => memberView(member, copy)).sort((a, b) => Number(b.seat) - Number(a.seat));
    const seat = roster.crews?.find(crew => crew.slug === slug)?.seats.find(entry => entry.role === role);
    const target = seat?.raid_seats ?? CREW_TARGETS[role];
    const filled = seat?.filled ?? roster.characters.filter(member => member.crew === slug && member.role.toLowerCase() === role && holdsRaidSeat(member.rank)).length;

    return { members, target, filled, open: seat?.open_raid_seats ?? Math.max(0, target - filled), href: `/roles/${paths[role]}` };
  };

  const rows = SEAT_ROLES.map(role => ({ role, label: say(copy, `team.crews.row.${role}`), onyx: side("onyx", role), amber: side("amber", role) }));

  const crews = CREWS.map(slug => {
    const count = roster.characters.filter(member => member.crew === slug).length;
    const needs = rows.flatMap(row => row[slug].open > 0 ? [say(copy, `team.crews.need.${row.role}`, { count: row[slug].open })] : []).join(", ");
    const state = needs ? say(copy, "team.crews.needs", { needs }) : say(copy, "team.crews.filled");

    return { slug, name: roster.crews?.find(crew => crew.slug === slug)?.name ?? CREW_NAMES[slug], count, needs: count === 0 ? `${say(copy, "team.crews.forming")} ${state}` : state };
  });

  const placed = roster.characters.some(member => member.crew != null);

  if (!placed) {
    for (const row of rows) row.onyx.members = roster.characters.filter(member => member.role.toLowerCase() === row.role).map(member => memberView(member, copy));
  }

  return { crews, rows, placed, unassigned: roster.characters.filter(member => !isSeatRole(member.role.toLowerCase()) || (placed && member.crew == null)).map(member => memberView(member, copy)), count: roster.characters.length };
}
