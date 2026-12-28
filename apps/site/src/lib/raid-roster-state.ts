export type RosterSeat = { id: number; group: number | null; role: string };

export function moveRosterSeat(
  seats: RosterSeat[],
  id: number,
  role: string,
  group: number | null,
  size: number,
  swapId?: number,
): RosterSeat[] | null {
  const next = seats.map((seat) => ({ ...seat }));
  const existing = next.find((seat) => seat.id === id);

  const target = next.find(
    (seat) => seat.id === swapId && seat.group === group,
  );

  const count = next.filter(
    (seat) => seat.group === group && seat.id !== id,
  ).length;

  if (group !== null && count >= Math.min(5, size - (group - 1) * 5) && !target)
    return null;

  if (target) target.group = existing?.group ?? null;

  if (existing) existing.group = group;
  else next.push({ id, group, role });

  return next;
}

export function rosterChanges(before: readonly RosterSeat[], after: readonly RosterSeat[]) {
  const old = new Map(before.map(seat => [seat.id, seat]));
  const next = new Map(after.map(seat => [seat.id, seat]));
  const changes = new Map<number, { from?: RosterSeat | undefined; to?: RosterSeat | undefined }>();

  for (const id of new Set([...old.keys(), ...next.keys()])) {
    const from = old.get(id);
    const to = next.get(id);

    if (from?.role !== to?.role || from?.group !== to?.group) changes.set(id, { from, to });
  }

  return changes;
}

export function rosterSnapshot(board: { id: number; revision: string; dirty: boolean; seats: RosterSeat[] }) {
  const { id, revision, dirty } = board;
  const seats = board.seats.map(seat => ({ ...seat }));

  return {
    seats, dirty,
    matches(other: typeof board | null) {
      return other !== null && other.id === id && other.revision === revision && !rosterChanges(seats, other.seats).size;
    },
  };
}
