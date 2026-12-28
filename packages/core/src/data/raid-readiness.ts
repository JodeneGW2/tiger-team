import { raidBuffs } from "./raid-buffs.ts";
import { rosterAbsences } from "./roster-absences.ts";

export interface PlanningBoard {
  title: string;
  size: number;
  optional: boolean;
  seats: { id: number; group: number | null; role: string }[];
  players: { id: number; name: string; class: string; spec: string | null; blocked: string | null }[];
}

export function readiness(board: PlanningBoard) {
  const players = new Map(board.players.map(player => [player.id, player]));
  const active: (PlanningBoard["players"][number] & { id: number; group: number; role: string })[] = [];
  let reserves = 0;

  for (const seat of board.seats) {
    const player = players.get(seat.id);

    if (!player || player.blocked) continue;

    if (seat.group === null) reserves += 1;
    else active.push({ ...player, ...seat, group: seat.group });
  }

  const ungrouped = active.some(player => player.group === 0);
  const coverage = raidBuffs(active.map(player => ({ ...player, group: player.group === 0 ? 1 : player.group })));
  const { away, withdrawn } = rosterAbsences(board.players, board.optional);
  const names = (list: { name: string }[]) => list.map(player => player.name);
  const tanks = active.filter(player => player.role === "tank").length;
  const healers = active.filter(player => player.role === "healer").length;

  const groups = Array.from({ length: ungrouped ? 0 : Math.ceil(board.size / 5) }, (_, i) => {
    const group = i + 1;
    const members = active.filter(player => player.group === group);

    return {
      group, count: members.length, capacity: Math.min(5, board.size - 5 * i),
      healers: members.filter(player => player.role === "healer").length,
      provided: coverage.groups[group]?.provided ?? [],
      warlock: members.some(player => player.class.toLowerCase() === "warlock"),
    };
  });

  return {
    title: board.title, size: board.size, filled: active.length, tanks, healers, damage: active.length - tanks - healers,
    reserves, away: names(away), withdrawn: names(withdrawn),
    provided: coverage.raid.provided, groups,
  };
}
