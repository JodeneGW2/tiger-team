import { raidBuffs } from "@tiger/core/raid-buffs";
import type { PlanningBoard } from "@tiger/core/raid-readiness";
import type { RosterSeat } from "./raid-roster-state.ts";

export function optimizeGroups(board: PlanningBoard): RosterSeat[] {
  const seats = board.seats.map(seat => ({ ...seat }));
  const players = new Map(board.players.map(player => [player.id, player]));

  const members = seats.flatMap(seat => {
    const player = players.get(seat.id);

    if (!player || player.blocked || seat.group === null) return [];
    const buffs = raidBuffs([{ ...player, group: 1 }]).groups[1]?.provided ?? [];

    return [{ seat, buffs }];
  });

  const score = (group: number) => {
    const party = members.filter(member => member.seat.group === group);

    return { healer: Number(party.some(member => member.seat.role === "healer")), buffs: new Set(party.flatMap(member => member.buffs)).size };
  };

  const swap = (a: RosterSeat, b: RosterSeat) => {
    [a.group, b.group] = [b.group, a.group];
  };

  const moved = new Set<number>();

  for (let pass = 0; pass < 4; pass++) {
    let best: { a: RosterSeat; b: RosterSeat; healers: number; buffs: number } | undefined;
    const scores = new Map<number, ReturnType<typeof score>>();

    for (const { seat } of members) {
      if (seat.group !== null && !scores.has(seat.group)) scores.set(seat.group, score(seat.group));
    }

    for (const { seat: a } of members) {
      if (a.group === null || moved.has(a.id)) continue;

      for (const { seat: b } of members) {
        if (b.id <= a.id || b.group === null || moved.has(b.id) || a.group === b.group) continue;
        const left = scores.get(a.group) ?? score(a.group);
        const right = scores.get(b.group) ?? score(b.group);
        swap(a, b);
        const nextLeft = score(b.group);
        const nextRight = score(a.group);
        swap(a, b);
        const healers = nextLeft.healer + nextRight.healer - left.healer - right.healer;
        const buffs = nextLeft.buffs + nextRight.buffs - left.buffs - right.buffs;

        if (healers < 0 || buffs < 0 || !(healers || buffs)) continue;

        if (!best || healers > best.healers || (healers === best.healers && buffs > best.buffs)) best = { a, b, healers, buffs };
      }
    }

    if (!best) break;
    swap(best.a, best.b);
    moved.add(best.a.id);
    moved.add(best.b.id);
  }

  return seats;
}
