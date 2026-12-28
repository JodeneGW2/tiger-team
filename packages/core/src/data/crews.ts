import type { PublicCrew } from "./public-roster.ts";
import { isClassSlug, isSeatRole, SEAT_ROLES, type ClassSlug, type SeatRole } from "./seat-board.ts";

export const CREWS = ["onyx", "amber"] as const;

export type CrewSlug = (typeof CREWS)[number];

export const CREW_NAMES: Readonly<Record<CrewSlug, string>> = { onyx: "Onyx", amber: "Amber" };

export function crewOfRaidTitle(title: string): CrewSlug | null {
  const named = CREWS.filter(crew => new RegExp(`\\b${CREW_NAMES[crew]}\\b`, "iu").test(title));

  return named.length === 1 ? named[0] ?? null : null;
}

export function raidCrew(title: string, signedUp: readonly (CrewSlug | null)[]): CrewSlug | null {
  const named = crewOfRaidTitle(title);

  if (named !== null) return named;
  const crews = new Set(signedUp.flatMap(crew => (crew === null ? [] : [crew])));

  return crews.size === 1 ? [...crews][0] ?? null : null;
}

export interface ScopedAssignment {
  readonly item_id: number | null;
  readonly item_name: string;
  readonly crew: CrewSlug | null;
}

function sameItem(left: ScopedAssignment, right: ScopedAssignment): boolean {
  return left.item_id !== null && right.item_id !== null ? left.item_id === right.item_id : left.item_name.trim().toLowerCase() === right.item_name.trim().toLowerCase();
}

export interface RaidAssignments<T> {
  readonly used: readonly T[];
  readonly open: readonly T[];
}

export function forRaidCrew<T extends ScopedAssignment>(rows: readonly T[], crew: CrewSlug | null): RaidAssignments<T> {
  if (crew !== null) return { used: rows.filter(row => row.crew === null || row.crew === crew), open: [] };
  const open = rows.filter(row => row.crew !== null && rows.some(other => other.crew !== null && other.crew !== row.crew && sameItem(row, other)));

  return { used: rows.filter(row => !open.includes(row)), open };
}

export const CREW_TARGETS: Readonly<Record<SeatRole, number>> = { tank: 2, healer: 5, melee: 8, ranged: 5 };

export function isCrewSlug(value: string | null | undefined): value is CrewSlug {
  return CREWS.some(slug => slug === value);
}

const RAID_RANKS: ReadonlySet<string> = new Set(["gm", "officer", "raider", "founding", "trial"]);

export function holdsRaidSeat(rank: string): boolean {
  return RAID_RANKS.has(rank);
}

export interface CrewCandidate {
  readonly first_name: string;
  readonly last_name: string;
  readonly class: string;
  readonly role: string;
  readonly rank: string;
  readonly crew?: CrewSlug | null | undefined;
}

export interface CrewRaider {
  readonly first_name: string;
  readonly last_name: string;
  readonly class: ClassSlug;
  readonly role: SeatRole;
  readonly crew: CrewSlug | null;
}

export function crewRaiders(members: readonly CrewCandidate[]): CrewRaider[] {
  return members.flatMap(member => {
    const slug = member.class.trim().toLowerCase();

    return holdsRaidSeat(member.rank) && isClassSlug(slug) && isSeatRole(member.role)
      ? [{ first_name: member.first_name, last_name: member.last_name, class: slug, role: member.role, crew: member.crew ?? null }]
      : [];
  });
}

export function deriveCrews(members: readonly CrewCandidate[]): PublicCrew[] {
  const raiders = crewRaiders(members);

  return CREWS.map(slug => ({
    slug,
    name: CREW_NAMES[slug],
    seats: SEAT_ROLES.map(role => {
      const filled = raiders.filter(raider => raider.crew === slug && raider.role === role).length;

      return { role, raid_seats: CREW_TARGETS[role], filled, open_raid_seats: Math.max(0, CREW_TARGETS[role] - filled) };
    }),
  }));
}
