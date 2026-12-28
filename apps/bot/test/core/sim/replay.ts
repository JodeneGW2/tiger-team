import { isAssigned, ledgers, simulate, type Action, type Credit, type Drop, type Ledger, type LedgerRow, type Raid, type Scenario } from "./oracle.ts";

export const epoch = 1_795_651_200;

export const iso = (at: number) => new Date((epoch + at) * 1000).toISOString();

export type Report = ReturnType<typeof simulate>["raids"][number];

export type Copy = Report["batches"][number]["copies"][number];

export type Decision = Extract<Copy, { decision: object }>["decision"];

export type Balance = { readonly member: string; readonly credit: string; readonly turn: number };

export type Change = { readonly before: Balance; readonly after: Balance };

export type Selection = { readonly winner: string; readonly ledger: string; readonly group: string; readonly changes: readonly Change[] };

export type Slot = {
  readonly status: string;
  readonly selection?: Selection | undefined;
  readonly exclusions: readonly string[];
  readonly incidents: readonly string[];
  readonly detail?: string | undefined;
  readonly claimFacts?: readonly string[] | undefined;
  readonly assignee?: string | undefined;
};

export type Result = {
  readonly slots: Readonly<Record<string, Slot>>;
  readonly book: Readonly<Record<Ledger, readonly Balance[]>>;
  readonly order: Readonly<Record<string, readonly string[]>>;
  readonly attendance?: Readonly<Record<string, number>>;
  readonly writer?: string | undefined;
  readonly closed?: Readonly<Record<string, Result["book"]>>;
  readonly publicLog?: readonly PublicLine[] | undefined;
};

export type PublicLine = { readonly slot: string; readonly line: string };

export function publicKind(ledger: Ledger): "need" | "offspec" | "prized" {
  return ledger === "ordinary" ? "need" : ledger;
}

export function fraction([num, den]: Credit): string {
  return `${num}/${den}`;
}

export function balance(row: LedgerRow): Balance {
  return { member: row.member, credit: fraction(row.credit), turn: row.turn };
}

export function compareMember(left: Balance, right: Balance): number {
  return left.member < right.member ? -1 : Number(left.member > right.member);
}

export function selection(decision: Decision): Selection {
  return { winner: decision.winner, ledger: decision.ledger, group: decision.group,
    changes: decision.changes.map(({ before, after }) => ({ before: balance(before), after: balance(after) }))
      .sort((left, right) => compareMember(left.before, right.before)),
  };
}

export function slotOf(copy: Copy): string {
  return "decision" in copy ? copy.decision.slotKey : copy.slotKey;
}

export function itemName(drop: Drop): string {
  return `Item ${drop.itemId}`;
}

export function gameName(character: string): string {
  return `${character.replaceAll("-", "_")} Test`;
}

export function present(intervals: readonly (readonly [number, number])[], at: number): boolean {
  return intervals.some(([from, to]) => from <= at && at < to);
}

export function asBook(rows: (ledger: Ledger) => readonly Balance[]): Result["book"] {
  return { ordinary: rows("ordinary"), prized: rows("prized"), offspec: rows("offspec") };
}

function incidentLine(incident: Report["batches"][number]["incidents"][number]): string {
  if ("kind" in incident) {
    return incident.kind === "late-claim" || incident.kind === "closed-season" ? incident.kind : `correction:${incident.from}:${incident.to}:${incident.by}`;
  }

  if ("actual" in incident) return `wrong-recipient:${incident.expected}:${incident.actual}`;

  return "turn-mismatch";
}

export function emptySlot(status = "missing"): Slot {
  return { status, exclusions: [], incidents: [] };
}

export type RaidInput = {
  readonly scenario: Scenario;
  readonly raid: Raid;
  readonly raidId: number;
  readonly ledgerRevision: number;
  readonly season: string;
  readonly opening: Readonly<Record<Ledger, readonly LedgerRow[]>>;
  readonly closedSeasons: readonly { readonly id: string; readonly ledgers: Readonly<Record<Ledger, readonly LedgerRow[]>> }[];
  readonly report: Report;
  readonly expected: Result;
};

function checkedBooks(scenario: Scenario, index: number, raid: Raid, atEnd = false) {
  const [start] = raid.scheduled ?? raid.actual;
  const blank: Raid = { ...raid, actual: [start, start], batches: [], actions: [], completed: false };
  const steps = [...scenario.steps.slice(0, index), atEnd ? raid : blank];

  return simulate({ ...scenario, steps });
}

export function raidInputs(scenario: Scenario): RaidInput[] {
  return scenario.steps.flatMap((raid, index) => {
    if (raid.kind !== "raid") return [];
    const start = checkedBooks(scenario, index, raid);
    const end = checkedBooks(scenario, index, raid, true);
    const initial = start.seasons.find(({ id }) => id === start.openSeason);
    const report = end.raids.at(-1);

    if (!initial || !report) throw new Error(`Missing raid pack for ${raid.id}.`);
    const season = initial.id;
    const closing = end.seasons.find(({ id }) => id === season);
    const slots: Record<string, Slot> = {};

    for (const boss of report.batches) {
      for (const copy of boss.copies) {
        const slot = slotOf(copy);
        const claims = boss.claims.find(({ slotKey }) => slotKey === slot);

        slots[slot] = {
          status: copy.status,
          selection: "decision" in copy ? selection(copy.decision) : undefined,
          exclusions: (claims?.excluded ?? [])
            .map(({ claim, reason }) => `${claim.member}:${reason}`).sort(),
          claimFacts: claims?.entries.flatMap(({ member, source, reason }) =>
            source === "correction" ? [`${member}:${reason ?? ""}`] : []).sort(),
          incidents: boss.incidents.filter(({ slotKey }) => slotKey === slot).map(incidentLine).sort(),
        };
      }
    }

    for (const boss of report.batches) {
      for (const entry of boss.assigned) {
        const statusOf = () => {
          if (entry.wrongRecipient) return "conflict";

          if (entry.delivered) return "delivered";

          return entry.held ? "held" : "pending";
        };

        slots[entry.slotKey] = { status: statusOf(), exclusions: [],
          incidents: boss.incidents.filter(({ slotKey }) => slotKey === entry.slotKey).map(incidentLine).sort(), assignee: entry.member };
      }
    }

    const items = new Map(raid.batches.flatMap(({ drops }) => drops.map((drop) => [drop.slotKey, itemName(drop)] as const)));

    const publicLog = report.batches.flatMap((boss) => [
      ...boss.copies.flatMap((copy) => "decision" in copy && copy.status === "delivered"
        ? [{ slot: copy.decision.slotKey, line: `${items.get(copy.decision.slotKey) ?? ""}|${copy.decision.winner}|${publicKind(copy.decision.ledger)}` }] : []),
      ...boss.assigned.flatMap((entry) => entry.delivered ? [{ slot: entry.slotKey, line: `${items.get(entry.slotKey) ?? ""}|${entry.member}|assigned` }] : []),
    ]);

    return [{
      scenario, raid, report, season,
      raidId: raid.package?.raidId ?? index + 1,
      ledgerRevision: raid.package?.ledgerRevision ?? 0,
      opening: initial.ledgers,
      closedSeasons: start.seasons.filter(({ id }) => id !== season),
      expected: {
        slots,
        order: Object.fromEntries(report.batches.map(({ id, order }) => [id, order])),
        book: asBook((ledger) => (closing?.ledgers[ledger] ?? []).map(balance).sort(compareMember)),
        attendance: Object.fromEntries(report.attendance.map(({ member, seconds }) => [member, seconds])),
        writer: report.writer,
        publicLog,
        closed: Object.fromEntries(end.seasons.filter(({ id }) => id !== season && start.seasons.some((known) => known.id === id)).map((closed) =>
          [closed.id, asBook((ledger) => closed.ledgers[ledger].map(balance).sort(compareMember))])),
      },
    }];
  });
}

export function players(input: RaidInput) {
  const byCharacter = new Map(input.raid.raiders.map((player) => [player.character, player]));

  const members = new Set(input.scenario.members.filter(({ joinedAt }) => joinedAt <= (input.raid.scheduled ?? input.raid.actual)[0])
    .map(({ id }) => id));

  const primary = new Map<string, string>();

  for (const player of input.raid.raiders) {
    if (!primary.has(player.member)) primary.set(player.member, player.character);
  }

  for (const id of [...input.scenario.members.map((member) => member.id), ...input.raid.officers]) {
    if (!primary.has(id)) primary.set(id, id);
  }

  const name = (id: string) => gameName(primary.get(id) ?? id);
  const member = new Map([...primary].map(([id, character]) => [gameName(character), id]));

  for (const [character, player] of byCharacter) member.set(gameName(character), player.member);

  const characters = [...member].flatMap(([character, id], index) => members.has(id) || input.raid.officers.includes(id) ? [{
    id: index + 1, name: character, member: id, member_id: id, main: name(id) === character, class: "WARRIOR",
    spec: byCharacter.get(primary.get(id) ?? "")?.approved.spec ?? "arms",
    role: byCharacter.get(primary.get(id) ?? "")?.approved.role ?? "dps",
    qualified: input.report.qualified.includes(id),
  }] : []);

  return { byCharacter, characters, name, member };
}

export type Players = ReturnType<typeof players>;

export function roster(input: RaidInput, people: Players, at: number) {
  const entries = input.raid.raiders.filter(({ group }) => present(group, at)).map(({ character, online }) => ({
    name: gameName(character), online: present(online, at), class: "WARRIOR",
  }));

  if (!input.raid.raiders.some(({ member }) => member === input.raid.writer)) {
    entries.push({ name: people.name(input.raid.writer), online: true, class: "WARRIOR" });
  }

  return entries;
}

export function rosterTimes(raid: Raid): number[] {
  const [start, end] = raid.actual;
  const offsets = new Set([start, end - 1]);

  for (const { group, online } of raid.raiders) {
    for (const interval of [...group, ...online]) {
      for (const at of interval) if (at >= start && at < end) offsets.add(at);
    }
  }

  for (let at = start; at < end; at += 300) offsets.add(at);

  return [...offsets].sort((left, right) => left - right);
}

export function availableActions(input: RaidInput): readonly Action[] {
  return [...input.raid.batches.flatMap(({ actions }) => actions), ...input.raid.actions ?? []];
}

export function proposed(boss: Report["batches"][number], slot: string): Decision | undefined {
  const final = boss.copies.find((copy) => slotOf(copy) === slot);

  if (final && "decision" in final) return final.decision;
  const preview = boss.initialPreview.find((copy) => slotOf(copy) === slot);

  return preview && "decision" in preview ? preview.decision : undefined;
}

export function prizedList(raid: Raid) {
  const ids = new Set<number>();
  const names = new Set<string>();

  for (const { drops } of raid.batches) {
    for (const drop of drops) {
      if (drop.category !== "prized" || isAssigned(drop)) continue;

      if (drop.itemId % 2 === 0) ids.add(drop.itemId);
      else names.add(itemName(drop));
    }
  }

  return { ids: [...ids], names: [...names] };
}

function seasonNames(scenario: Scenario): ReadonlySet<string> {
  return new Set([...scenario.seasons.map(({ id }) => id), ...scenario.firstDraw ? [scenario.firstDraw.season] : [],
    ...scenario.steps.flatMap((step) => step.kind === "transition" ? [step.to] : [])]);
}

export function mappedSeason(raid: RaidInput["raid"], drop: Drop): string | undefined {
  return mapActions(raid).filter(({ itemId }) => itemId === drop.itemId).at(-1)?.season;
}

export function mapActions(raid: RaidInput["raid"]): readonly { readonly itemId: number; readonly season: string; readonly by: string; readonly at: number }[] {
  const itemIds = new Map(raid.batches.flatMap(({ drops }) => drops.map((entry) => [entry.slotKey, entry.itemId] as const)));

  return raid.batches.flatMap(({ actions }) => actions).concat(raid.actions ?? []).flatMap((action: Action) => {
    const itemId = action.kind === "map-season" ? itemIds.get(action.slotKey) : undefined;

    return action.kind === "map-season" && itemId !== undefined ? [{ itemId, season: action.season, by: action.by, at: action.at }] : [];
  }).sort((left, right) => left.at - right.at);
}

export function closedSeasonItem(input: RaidInput, drop: Drop): boolean {
  return input.closedSeasons.some(({ id }) => id === (mappedSeason(input.raid, drop) ?? drop.season));
}

export function seasonId(input: RaidInput, drop: Drop): number {
  const closed = input.closedSeasons.findIndex(({ id }) => id === (mappedSeason(input.raid, drop) ?? drop.season));

  return opensInSeason(input, drop) ? 1 : closed < 0 ? 99 : closed + 2;
}

export function itemSeasons(input: RaidInput): { item_id: number; season_id: number }[] {
  const mapped = new Map<number, number>();

  for (const drop of input.raid.batches.flatMap(({ drops }) => drops)) {
    const season = seasonId(input, drop);

    if (season !== 99 && mappedSeason(input.raid, drop) === undefined) mapped.set(drop.itemId, season);
  }

  return [...mapped].map(([item_id, season_id]) => ({ item_id, season_id }));
}

export function opensInSeason(input: RaidInput, drop: Drop): boolean {
  return drop.season === input.season || mappedSeason(input.raid, drop) === input.season || (input.closedSeasons.length === 0 && !seasonNames(input.scenario).has(drop.season));
}

export function assignmentsOf(raid: Raid): readonly { readonly itemId: number; readonly member: string }[] {
  return raid.batches.flatMap(({ drops }) => drops.filter(isAssigned).map((drop) => ({ itemId: drop.itemId, member: drop.assigned ?? "" })));
}

export function startingTurns(input: RaidInput, people: Players) {
  const accounts = (ledger: Ledger) => input.opening[ledger].map(({ member, credit, turn }) => ({
    name: people.name(member), credit: fraction(credit), turn,
  }));

  return Object.fromEntries(ledgers.map((ledger) => [ledger, accounts(ledger)]));
}

export const reasons = new Map(Object.entries({
  "already won copy in batch": "already-won-copy",
  "Not eligible for loot.": "not-entitled",
  "Guest cannot claim.": "guest",
  "Not a raid-rank character in the guild records.": "guest",
  "Left the raid group.": "recipient-left",
  "Joined after boss kill.": "absent-at-kill",
  "Did not reconnect before raid end.": "offline-at-raid-end",
  "Main-spec claims exist.": "lower-group",
  "Qualified claims exist.": "lower-group",
  "Not in the group of the decision.": "recipient-left",
  "Not the main character of the member.": "wrong-character",
  "No account in the ledgers of the item's season.": "not-enrolled",
  "window_closed": "outside-claim-window",
  "joined_after_kill": "absent-at-kill",
}));

export function settlesAtDeadline(input: RaidInput): boolean {
  const open = ["pending", "blocked", "unresolved"];

  return input.scenario.id !== "contradictory delivery after D1 settlement" && !Object.values(input.expected.slots).some(({ status }) => open.includes(status));
}
