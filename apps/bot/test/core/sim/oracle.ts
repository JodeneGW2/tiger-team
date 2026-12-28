import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

export type Credit = readonly [numerator: bigint, denominator: bigint];

export function credit(numerator: bigint, denominator = 1n): Credit {
  if (denominator <= 0n) throw new RangeError("The credit denominator must be positive.");
  let dividend = numerator < 0n ? -numerator : numerator;
  let divisor = denominator;

  while (divisor !== 0n) {
    [dividend, divisor] = [divisor, dividend % divisor];
  }

  return [numerator / dividend, denominator / dividend];
}

export function addCredit(left: Credit, right: Credit): Credit {
  return credit(left[0] * right[1] + right[0] * left[1], left[1] * right[1]);
}

export const ledgers = ["ordinary", "prized", "offspec"] as const;

export type Ledger = (typeof ledgers)[number];

export type LedgerRow = { readonly member: string; readonly credit: Credit; readonly turn: number };

export type Season = { readonly id: string; readonly ledgers: Record<Ledger, readonly LedgerRow[]> };

export type Interval = readonly [start: number, end: number];

export type Role = { readonly spec: string; readonly role: string };

export type Member = { readonly id: string; readonly joinedAt: number; readonly creditedRaids: readonly string[] };

export type Raider = {
  readonly member: string;
  readonly character: string;
  readonly approved: Role;
  readonly hasAddon: boolean;
  readonly group: readonly Interval[];
  readonly online: readonly Interval[];
  readonly bench: readonly Interval[];
};

type Choice = "main" | "offspec" | "pass";

export type Claim = {
  readonly member: string;
  readonly character: string;
  readonly choice: Choice;
  readonly at: number;
  readonly reason?: "unusable";
};

export type Need = {
  readonly member: string;
  readonly entitled: boolean;
  readonly mainUpgradeFor: Role | null;
  readonly offspecUpgrade: boolean;
};

export const LEGENDARY_QUALITY = 5;

export type Drop = {
  readonly slotKey: string;
  readonly itemId: number;
  readonly season: string;
  readonly category: "ordinary" | "prized";
  readonly quality?: number;
  readonly assigned?: string;
  readonly multiSlot: boolean;
  readonly claims: readonly Claim[];
  readonly needs: readonly Need[];
};

type WriterAction = { readonly by: string; readonly at: number; readonly slotKey: string };

export type Action =
  | { readonly kind: "handoff"; readonly from: string; readonly to: string; readonly at: number;
      readonly method: "officer" | "master-looter-change" }
  | (WriterAction & { readonly kind: "given"; readonly to: string; readonly checkpointTurn?: number })
  | (WriterAction & { readonly kind: "give-selected" | "failed-delivery" })
  | (WriterAction & { readonly kind: "proxy"; readonly member: string; readonly choice: Choice })
  | (WriterAction & { readonly kind: "correction"; readonly revision: number; readonly member: string;
      readonly reason: "already-owned" | "breaks-set-bonus" })
  | (WriterAction & { readonly kind: "map-season"; readonly season: string })
  | (WriterAction & { readonly kind: "undelivered" })
  | (WriterAction & { readonly kind: "dispose"; readonly disposition: "bank" | "disenchant" })
  | (WriterAction & { readonly kind: "override"; readonly to: string });

type CloseReason = "timer" | "all_answered" | "manual";

export type BatchOrder = (batch: Batch, sessionSeed: number, session: Raid) => readonly string[];

export function isAssigned(drop: Drop): boolean {
  return drop.assigned !== undefined && (drop.quality ?? 4) >= LEGENDARY_QUALITY;
}

export function categoryOf(drop: Drop): "ordinary" | "prized" {
  return drop.category === "prized" || (drop.quality ?? 4) >= LEGENDARY_QUALITY ? "prized" : "ordinary";
}

export function batchKey(value: string): bigint {
  let key = 2166136261n;

  for (const byte of Buffer.from(value)) key = ((key ^ BigInt(byte)) * 16777619n) % 4294967296n;

  return key;
}

export function policyBatchOrder(batch: Batch, raidId: number, ledgerRevision: number): readonly string[] {
  return batch.drops.filter((drop) => !isAssigned(drop)).map((drop) => ({
    category: categoryOf(drop), slotKey: drop.slotKey, key: batchKey(`${raidId}:${ledgerRevision}:${batch.id}:${drop.slotKey}`),
  })).sort((left, right) => {
    if (left.category !== right.category) return left.category === "prized" ? -1 : 1;

    if (left.key !== right.key) return left.key < right.key ? -1 : 1;

    return Buffer.compare(Buffer.from(left.slotKey), Buffer.from(right.slotKey));
  }).map(({ slotKey }) => slotKey);
}

export type Batch = {
  readonly id: string;
  readonly openedAt: number;
  readonly closedAt: number;
  readonly closedBy?: CloseReason;
  readonly drops: readonly Drop[];
  readonly savedOrder?: readonly string[];
  readonly actions: readonly Action[];
};

export type Raid = {
  readonly kind: "raid";
  readonly id: string;
  readonly sessionSeed: number;
  readonly package?: { readonly raidId: number; readonly ledgerRevision: number };
  readonly checkpoint: string;
  readonly scheduled: Interval | null;
  readonly actual: Interval;
  readonly completed: boolean;
  readonly writer: string;
  readonly officers: readonly string[];
  readonly raiders: readonly Raider[];
  readonly batches: readonly Batch[];
  readonly actions?: readonly Action[];
};

export type Transition = {
  readonly kind: "transition";
  readonly at: number;
  readonly from: string;
  readonly to: string;
  readonly version: number;
  readonly correctedClosing?: Season;
};

export type Scenario = {
  readonly id: string;
  readonly members: readonly Member[];
  readonly seasons: readonly Season[];
  readonly openSeason?: string;
  readonly firstDraw?: { readonly season: string; readonly seed: string; readonly roster: readonly string[] };
  readonly steps: readonly (Raid | Transition)[];
};

type Group = "main" | "offspec" | "qualified main" | "recruit main" | "qualified offspec" | "recruit offspec";

type Change = { readonly before: LedgerRow; readonly after: LedgerRow };

type Decision = {
  readonly slotKey: string;
  readonly season: string;
  readonly checkpoint: string;
  readonly ledger: Ledger;
  readonly group: Group;
  readonly selected: readonly string[];
  readonly winner: string;
  readonly changes: readonly Change[];
};

type NoAward =
  | { readonly slotKey: string; readonly status: "unresolved"; readonly reason: string }
  | { readonly slotKey: string; readonly status: "optional"; readonly allocation: "free-roll" }
  | { readonly slotKey: string; readonly status: "unclaimed" | "blocked" | "conflict" | "undelivered" };

type CopyResult = NoAward | { readonly status: "pending" | "delivered"; readonly decision: Decision };

type Attempt = {
  readonly action: Action;
  readonly result: "accepted" | "wrong-writer" | "invalid-handoff" | "out-of-order" | "wrong-recipient" |
    "offline" | "recipient-left" | "duplicate" | "failed-delivery" | "invalid-proxy" | "invalid-correction" |
    "turn-mismatch" | "invalid-mapping" | "preference" | "correction-incident";
};

type LockedClaim = Pick<Claim, "member" | "choice" | "at"> & {
  readonly source: "addon" | "lm_proxy" | "timeout" | "correction";
  readonly reason?: Claim["reason"] | "already-owned" | "breaks-set-bonus";
};

type Exclusion = {
  readonly claim: LockedClaim;
  readonly reason: "outside-claim-window" | "wrong-character" | "no-addon" | "absent-at-kill" | "offline-at-click" |
    "guest" | "not-enrolled" | "not-entitled" | "not-an-upgrade" | "already-won-copy" | "lower-group" |
    "recipient-left" | "offline-at-raid-end";
};

type RecipientIncident = {
  readonly slotKey: string;
  readonly expected: string;
  readonly actual: string;
  readonly by: string;
  readonly at: number;
};

type Incident = RecipientIncident | {
  readonly kind: "late-claim";
  readonly slotKey: string;
  readonly member: string;
  readonly at: number;
} | {
  readonly kind: "closed-season";
  readonly slotKey: string;
  readonly at: number;
} | {
  readonly slotKey: string;
  readonly member: string;
  readonly expectedTurn: number;
  readonly reportedTurn: number;
  readonly by: string;
  readonly at: number;
} | {
  readonly kind: "correction-after-delivery";
  readonly slotKey: string;
  readonly itemId: number;
  readonly award: Decision;
  readonly from: string;
  readonly to: string;
  readonly member: string;
  readonly reason: "already-owned" | "breaks-set-bonus";
  readonly by: string;
  readonly at: number;
  readonly resolution: null;
};

type BatchResult = {
  readonly id: string;
  readonly order: readonly string[];
  readonly closedAt: number;
  readonly closedBy: CloseReason;
  readonly claims: readonly {
    readonly slotKey: string; readonly revision: number; readonly locked: readonly LockedClaim[];
    readonly entries: readonly LockedClaim[];
    readonly excluded: readonly Exclusion[];
  }[];
  readonly incidents: readonly Incident[];
  readonly assigned: readonly AssignedCopy[];
  readonly dispositions: readonly { readonly slotKey: string; readonly disposition: "bank" | "disenchant" }[];
  readonly initialPreview: readonly CopyResult[];
  readonly copies: readonly CopyResult[];
  readonly attempts: readonly Attempt[];
  readonly issues: readonly string[];
};

type SavedSnapshot = {
  readonly transition: Transition;
  readonly status: "saved";
  readonly boundaryAt: number;
  readonly source: Season;
  readonly target: Season;
};

type Snapshot = SavedSnapshot | { readonly transition: Transition; readonly status: "unresolved" | "incident" | "waiting" };

function comparePriority(left: LedgerRow, right: LedgerRow): number {
  const difference = left.credit[0] * right.credit[1] - right.credit[0] * left.credit[1];

  if (difference === 0n) return left.turn - right.turn;

  return difference > 0n ? -1 : 1;
}

function nextTurn(rows: readonly LedgerRow[]): number {
  const turn = Math.max(0, ...rows.map((row) => row.turn)) + 1;

  if (!Number.isSafeInteger(turn)) throw new RangeError("The next turn exceeds the exact integer range.");

  return turn;
}

function enroll(state: Books, at: number): void {
  const season = state.seasons.get(state.openSeason ?? "");

  if (!season) return;
  const accounts = { ...season.ledgers };
  let changed = false;

  for (const ledger of ledgers) {
    const rows = accounts[ledger];
    const missing = state.members.filter((member) => member.joinedAt <= at && !rows.some((row) => row.member === member.id));

    if (missing.length === 0) continue;
    let turn = nextTurn(rows);

    if (!Number.isSafeInteger(turn + missing.length - 1)) throw new RangeError("The next turn exceeds the exact integer range.");
    const additions = missing.map(({ id: member }) => ({ member, credit: credit(0n), turn: turn++ }));
    accounts[ledger] = [...rows, ...additions];
    changed = true;
  }

  if (changed) state.seasons.set(season.id, { id: season.id, ledgers: accounts });
}

function contains(intervals: readonly Interval[], at: number): boolean {
  return intervals.some(([start, end]) => start <= at && at < end);
}

function presentAtEnd(intervals: readonly Interval[], end: number): boolean {
  return intervals.some(([start, to]) => start < end && end <= to);
}

function attendance(raid: Raid, characters: readonly Raider[]): number {
  if (!raid.scheduled) return 0;
  const [actualStart, actualEnd] = raid.actual;
  const [scheduledStart, scheduledEnd] = raid.scheduled;
  const end = Math.min(actualEnd, scheduledEnd, scheduledStart + 120 * 60);
  const intervals: Interval[] = [];

  for (const raider of characters) {
    intervals.push(...raider.bench);

    for (const [groupStart, groupEnd] of raider.group) {
      for (const [onlineStart, onlineEnd] of raider.online) {
        intervals.push([Math.max(actualStart, groupStart, onlineStart), Math.min(groupEnd, onlineEnd)]);
      }
    }
  }

  let seconds = 0;
  let countedUntil = scheduledStart;

  for (const [from, to] of intervals.sort(([left], [right]) => left - right)) {
    const begin = Math.max(countedUntil, from);
    const finish = Math.min(end, to);

    if (finish <= begin) continue;
    seconds += finish - begin;
    countedUntil = finish;
  }

  return seconds;
}

function claimed(batch: Batch): readonly Drop[] {
  return batch.drops.filter((drop) => !isAssigned(drop));
}

function batchOrder(batch: Batch, session: Raid, shuffle?: BatchOrder): readonly Drop[] | null {
  const claims = claimed(batch);
  const prized = claims.filter((drop) => categoryOf(drop) === "prized");
  const ordinary = claims.filter((drop) => categoryOf(drop) === "ordinary");

  const calculated = shuffle?.(batch, session.sessionSeed, session) ?? (session.package
    ? policyBatchOrder(batch, session.package.raidId, session.package.ledgerRevision) : undefined);

  const order = (batch.savedOrder ?? calculated ?? (prized.length <= 1 && ordinary.length <= 1
    ? [...prized, ...ordinary].map((drop) => drop.slotKey)
    : [])).filter((key) => claims.some((drop) => drop.slotKey === key));

  if (order.length !== claims.length || new Set(order).size !== order.length) return null;

  if (calculated && (calculated.length !== order.length || order.some((key, index) => key !== calculated[index]))) return null;
  const bySlot = new Map(claims.map((drop) => [drop.slotKey, drop]));
  const drops: Drop[] = [];

  for (const key of order) {
    const drop = bySlot.get(key);

    if (!drop || (drops.length >= prized.length) !== (categoryOf(drop) === "ordinary")) return null;
    drops.push(drop);
  }

  return drops;
}

type Assessment = { readonly result: CopyResult; readonly excluded: readonly Exclusion[] };

type Copy = {
  drop: Drop;
  readonly number: number;
  readonly entries: Map<string, LockedClaim>;
  readonly excluded: Exclusion[];
  readonly departed: Set<string>;
  revision: number;
  locked: readonly LockedClaim[];
  preview: CopyResult;
  current: Assessment;
  final?: Assessment;
  booked?: number;
  fallbackAt?: number;
  conflict?: Incident;
  duplicate: boolean;
  disposition?: "bank" | "disenchant";
};

type Books = {
  readonly seasons: Map<string, Season>;
  readonly members: readonly Member[];
  readonly joined: ReadonlyMap<string, number>;
  openSeason: string | undefined;
};

type RaidState = {
  readonly session: Raid;
  readonly raiders: ReadonlyMap<string, Raider>;
  readonly qualified: ReadonlySet<string>;
  readonly openSeason: string | undefined;
  writer: string;
  at: number;
  ended: boolean;
};

export type AssignedCopy = {
  readonly slotKey: string;
  readonly itemId: number;
  readonly member: string;
  readonly held: boolean;
  delivered: boolean;
  wrongRecipient: boolean;
};

type Boss = {
  readonly batch: Batch;
  readonly assigned: AssignedCopy[];
  readonly raid: RaidState;
  readonly ordered: boolean;
  readonly copies: readonly Copy[];
  readonly closedAt: number;
  readonly closedBy: CloseReason;
  readonly attempts: Attempt[];
  readonly incidents: Incident[];
  readonly issues: string[];
  readonly availability: "scheduled" | "optional" | "outside-window";
};

const ordinaryGroups: readonly Group[] = ["main", "offspec"];

const prizedGroups: readonly Group[] = ["qualified main", "recruit main", "qualified offspec", "recruit offspec"];

type BatchWins = Map<number, Map<string, Choice>>;

function recordCopy(winners: BatchWins, copy: Copy, member: string): void {
  const claim = copy.entries.get(member);

  if (!claim) throw new Error(`Missing claim for ${member}`);
  const item = winners.get(copy.drop.itemId) ?? new Map<string, Choice>();
  item.set(member, claim.choice);
  winners.set(copy.drop.itemId, item);
}

function lockClaims(copy: Copy, boss: Boss): void {
  const { batch, closedAt } = boss;
  const { raiders } = boss.raid;

  for (const click of copy.drop.claims.toSorted((left, right) => left.at - right.at)) {
    const raider = raiders.get(click.member);
    const claim: LockedClaim = { ...click, source: "addon" };
    let reason: Exclusion["reason"] | undefined;

    if (click.at < batch.openedAt || click.at >= closedAt) reason = "outside-claim-window";
    else if (!raider || !contains(raider.group, batch.openedAt)) reason = "absent-at-kill";
    else if (click.character !== raider.character) reason = "wrong-character";
    else if (!raider.hasAddon) reason = "no-addon";
    else if (!contains(raider.online, click.at)) reason = "offline-at-click";

    if (reason) copy.excluded.push({ claim, reason });
    else copy.entries.set(claim.member, claim);
  }

  for (const raider of raiders.values()) {
    if (contains(raider.group, batch.openedAt) && !copy.entries.has(raider.member)) {
      copy.entries.set(raider.member, { member: raider.member, choice: "pass", source: "timeout", at: closedAt });
    }
  }

  copy.locked = [...copy.entries.values()];
}

function unavailable(raider: Raider | undefined, end: number): Exclusion["reason"] | undefined {
  if (!raider || !presentAtEnd(raider.group, end)) return "recipient-left";

  if (!presentAtEnd(raider.online, end)) return "offline-at-raid-end";

  return undefined;
}

function lateClaim(copy: Copy, boss: Boss, books: Books): LockedClaim | undefined {
  const start = (boss.raid.session.scheduled ?? boss.raid.session.actual)[0];

  return [...copy.entries.values()].find(({ member, choice }) => choice !== "pass" && (books.joined.get(member) ?? Number.NEGATIVE_INFINITY) > start);
}

function select(copy: Copy, boss: Boss, books: Books, won: ReadonlyMap<string, Choice>, atRaidEnd?: number): Assessment {
  const { drop } = copy;
  const { qualified, raiders, session } = boss.raid;
  const season = books.seasons.get(drop.season) ?? (books.seasons.size === 1 ? [...books.seasons.values()][0] : undefined);
  const excluded = [...copy.excluded];

  if (!season) return { result: { slotKey: drop.slotKey, status: "unresolved", reason: "item-season" }, excluded };
  const needs = new Map(drop.needs.map((need) => [need.member, need]));
  const groups = new Map<Group, LockedClaim[]>();

  for (const claim of copy.entries.values()) {
    const { member, choice } = claim;

    if (choice === "pass") continue;
    const need = needs.get(member);
    const approved = raiders.get(member)?.approved;
    const joined = books.joined.get(member);
    const ledger = choice === "offspec" ? "offspec" : categoryOf(drop);
    const prior = won.get(member);
    let reason: Exclusion["reason"] | undefined;

    if (joined === undefined) reason = "guest";
    else if (joined > claim.at || !season.ledgers[ledger].some((row) => row.member === member)) reason = "not-enrolled";
    else if (!need?.entitled) reason = "not-entitled";
    else if (choice === "main" && (!approved || need.mainUpgradeFor?.spec !== approved.spec ||
      need.mainUpgradeFor.role !== approved.role)) reason = "not-an-upgrade";
    else if (choice === "offspec" && !need.offspecUpgrade) reason = "not-an-upgrade";
    else if (prior && (!drop.multiSlot || copy.number > 2 || choice !== "main" || prior !== "main")) reason = "already-won-copy";
    else if (copy.departed.has(member)) reason = "recipient-left";
    else if (atRaidEnd !== undefined) reason = unavailable(raiders.get(member), atRaidEnd);

    if (reason) {
      excluded.push({ claim, reason });
      continue;
    }

    const group: Group = categoryOf(drop) === "ordinary" ? choice
      : qualified.has(member) ? `qualified ${choice}` : `recruit ${choice}`;

    const claimants = groups.get(group) ?? [];
    claimants.push(claim);
    groups.set(group, claimants);
  }

  const group = (categoryOf(drop) === "prized" ? prizedGroups : ordinaryGroups).find((candidate) => groups.has(candidate));

  if (!group) return { result: { slotKey: drop.slotKey, status: "unclaimed" }, excluded };

  for (const [other, claimants] of groups) {
    if (other !== group) excluded.push(...claimants.map((claim): Exclusion => ({ claim, reason: "lower-group" })));
  }

  const ledger = group.endsWith("offspec") ? "offspec" : categoryOf(drop);
  const rows = season.ledgers[ledger];
  const claimants = new Set(groups.get(group)?.map(({ member }) => member));
  const selected = rows.filter(({ member }) => claimants.has(member)).sort(comparePriority);
  const [winner] = selected;

  if (!winner) throw new Error(`Missing selected claimant for ${drop.slotKey}`);
  const size = BigInt(selected.length);
  const winnerTurn = size === 1n ? winner.turn : nextTurn(rows);

  const changes = selected.map((before): Change => ({
    before,
    after: size === 1n ? before : {
      member: before.member,
      credit: addCredit(before.credit, credit(before === winner ? 1n - size : 1n, size)),
      turn: before === winner ? winnerTurn : before.turn,
    },
  }));

  return { result: { status: "pending", decision: {
    slotKey: drop.slotKey, season: season.id, checkpoint: session.checkpoint, ledger, group, winner: winner.member,
    selected: selected.map((row) => row.member), changes,
  } }, excluded };
}

function book(seasons: Map<string, Season>, decision: Decision): void {
  if (decision.changes.length === 1) return;
  const { season: id, ledger, changes } = decision;
  const season = seasons.get(id);

  if (!season) throw new Error(`Missing season ${id} for ${decision.slotKey}`);
  const rows = season.ledgers[ledger].map((row) => changes.find(({ before }) => before.member === row.member)?.after ?? row);
  seasons.set(id, { id, ledgers: { ...season.ledgers, [ledger]: rows } });
}

function unbook(seasons: Map<string, Season>, decision: Decision): void {
  if (decision.changes.length === 1) return;
  const { season: id, ledger, changes } = decision;
  const season = seasons.get(id);

  if (!season) throw new Error(`Missing season ${id} for ${decision.slotKey}`);
  const rows = season.ledgers[ledger].map((row) => changes.find(({ after }) => after.member === row.member)?.before ?? row);
  seasons.set(id, { id, ledgers: { ...season.ledgers, [ledger]: rows } });
}

function prepare(batch: Batch, raid: RaidState, shuffle?: BatchOrder): Boss {
  const order = batchOrder(batch, raid.session, shuffle);
  const numbers = new Map<number, number>();

  const copies = (order ?? claimed(batch)).map((drop): Copy => {
    const number = (numbers.get(drop.itemId) ?? 0) + 1;
    numbers.set(drop.itemId, number);
    const blocked = { slotKey: drop.slotKey, status: "blocked" } as const;

    return { drop, number, entries: new Map(), excluded: [], departed: new Set(), revision: 0, locked: [], preview: blocked,
      current: { result: blocked, excluded: [] }, duplicate: false,
    };
  });

  const availability = !raid.session.scheduled ? "optional"
    : contains([raid.session.actual], batch.openedAt) ? "scheduled" : "outside-window";

  const assigned = batch.drops.filter(isAssigned).map((drop): AssignedCopy => ({
    slotKey: drop.slotKey, itemId: drop.itemId, member: drop.assigned ?? "",
    held: !contains(raid.raiders.get(drop.assigned ?? "")?.group ?? [], batch.openedAt), delivered: false, wrongRecipient: false,
  }));

  return {
    batch, raid, ordered: order !== null, copies, availability, assigned,
    closedAt: Math.min(batch.closedAt, batch.openedAt + 30), closedBy: batch.closedBy ?? "timer",
    attempts: [], incidents: [], issues: [],
  };
}

type Pending = Pick<Decision, "season" | "ledger" | "selected">;

class Allocations {
  readonly books: Books;
  readonly bosses: Boss[] = [];
  readonly seenCopies = new Map<string, Boss>();
  readonly deliveredIn = new Set<string>();
  readonly variantSeasons = new Map<number, string>();
  bookings = 0;

  constructor(books: Books) {
    this.books = books;
  }

  close(boss: Boss): void {
    const { batch, copies, closedAt, closedBy, raid } = boss;

    for (const copy of copies) {
      this.applyMapping(copy);
      lockClaims(copy, boss);
    }

    if (closedAt < batch.openedAt) boss.issues.push("invalid-close-time");

    if (!boss.ordered) boss.issues.push("batch-order");

    if (boss.availability === "outside-window") boss.issues.push("outside-window");

    if (closedBy === "all_answered") {
      for (const { member, hasAddon, group, online } of raid.raiders.values()) {
        if (!contains(group, closedAt) || !contains(online, closedAt)) continue;

        if (!hasAddon || copies.some((copy) => copy.entries.get(member)?.source !== "addon")) {
          boss.issues.push("invalid-all-answered");
          break;
        }
      }
    }

    this.bosses.push(boss);
    const pending = this.refresh(boss);

    if (boss.availability !== "scheduled" || boss.issues.length > 0) {
      for (const copy of copies) copy.preview = copy.current.result;

      return;
    }

    const working: Books = { ...this.books, seasons: new Map(this.books.seasons) };
    const wins: BatchWins = new Map();
    let wait = false;

    for (const copy of copies) {
      if (copy.duplicate || wait) continue;
      const { result } = select(copy, boss, working, wins.get(copy.drop.itemId) ?? new Map());

      if (result.status === "pending") {
        if (pending.some((hold) => sharesClaimant(hold, result.decision))) continue;

        book(working.seasons, result.decision);
        recordCopy(wins, copy, result.decision.winner);
      }

      copy.preview = result;
      wait = result.status === "unresolved";
    }
  }

  delivered(): readonly (readonly [Boss, Copy])[] {
    return this.bosses.flatMap((boss) => boss.copies.flatMap((copy) =>
      !copy.duplicate && copy.final?.result.status === "delivered" ? [[boss, copy] as const] : []));
  }

  refresh(previewFor?: Boss): readonly Pending[] {
    const seasons = new Map(this.books.seasons);

    this.unbookLater(this.delivered(), seasons);

    const books: Books = { ...this.books, seasons };
    const pending: Pending[] = [];
    let previewHolds: readonly Pending[] = [];

    for (const boss of this.bosses) {
      const wins: BatchWins = new Map();
      let wait = false;

      if (boss === previewFor) previewHolds = pending.slice();

      for (const copy of boss.copies) {
        const { slotKey } = copy.drop;
        const owner = this.seenCopies.get(slotKey);
        copy.duplicate = boss.availability === "scheduled" && owner !== undefined && boss !== owner;

        if (copy.duplicate) continue;

        if (copy.final) {
          if (copy.final.result.status === "delivered") {
            recordCopy(wins, copy, copy.final.result.decision.winner);
            book(seasons, copy.final.result.decision);
          }

          continue;
        }

        if (boss.availability === "optional") {
          copy.current = { result: { slotKey, status: "optional", allocation: "free-roll" }, excluded: copy.excluded };
        } else if (boss.issues.length > 0) {
          copy.current = { result: { slotKey, status: "unresolved", reason: boss.issues.join(",") }, excluded: copy.excluded };
        } else if (wait) {
          copy.current = { result: { slotKey, status: "blocked" }, excluded: copy.excluded };
        } else if (books.seasons.has(copy.drop.season) && copy.drop.season !== boss.raid.openSeason) {
          if (!copy.conflict) {
            copy.conflict = { kind: "closed-season", slotKey, at: boss.closedAt };
            boss.incidents.push(copy.conflict);
          }

          copy.current = { result: { slotKey, status: "conflict" }, excluded: copy.excluded };
        } else {
          const claim = lateClaim(copy, boss, books);

          if (claim) {
            if (!copy.conflict) {
              copy.conflict = { kind: "late-claim", slotKey, member: claim.member, at: claim.at };
              boss.incidents.push(copy.conflict);
            }

            copy.current = { result: { slotKey, status: "conflict" }, excluded: copy.excluded };
            continue;
          }

          const won = wins.get(copy.drop.itemId) ?? new Map();
          let assessment = select(copy, boss, books, won, copy.fallbackAt);

          while (!copy.conflict && assessment.result.status === "pending") {
            const { winner } = assessment.result.decision;
            const group = boss.raid.raiders.get(winner)?.group ?? [];

            if (boss.raid.ended || contains(group, boss.raid.at)) break;
            copy.departed.add(winner);
            assessment = select(copy, boss, books, won, copy.fallbackAt);
          }

          const end = boss.raid.session.actual[1];

          if (boss.raid.ended && copy.fallbackAt === undefined && !copy.conflict && assessment.result.status === "pending" &&
            unavailable(boss.raid.raiders.get(assessment.result.decision.winner), end)) {
            copy.fallbackAt = end;
            assessment = select(copy, boss, books, won, end);
          }

          const { result, excluded } = assessment;

          if (result.status === "unclaimed" || result.status === "pending") {
            if (result.status === "pending" && pending.some((hold) => sharesClaimant(hold, result.decision))) {
              copy.current = { result: { slotKey, status: "blocked" }, excluded };
              continue;
            }

            this.seenCopies.set(slotKey, boss);
          }

          if (result.status === "pending" && !(copy.conflict && "actual" in copy.conflict)) pending.push(result.decision);
          copy.current = copy.conflict ? { result: { slotKey, status: "conflict" }, excluded } : assessment;
          wait = copy.current.result.status === "unresolved";
        }
      }
    }

    return previewHolds;
  }

  deliveredAfter(boss: Boss, copy: Copy, season: string): readonly (readonly [Boss, Copy])[] {
    const later: (readonly [Boss, Copy])[] = [];
    let passed = false;

    for (const other of this.bosses) {
      for (const entry of other.copies) {
        if (entry === copy) passed = true;
        else if (passed && !entry.duplicate && entry.final?.result.status === "delivered" && entry.final.result.decision.season === season) later.push([other, entry]);
      }
    }

    return later;
  }

  unbookLater(later: readonly (readonly [Boss, Copy])[], seasons: Books["seasons"]): void {
    for (const [, entry] of later.toSorted((left, right) => (right[1].booked ?? 0) - (left[1].booked ?? 0))) {
      if (entry.final?.result.status === "delivered") unbook(seasons, entry.final.result.decision);
    }
  }

  rebookLater(later: readonly (readonly [Boss, Copy])[]): void {
    for (const [boss, entry] of later) {
      const wins: BatchWins = new Map();

      for (const earlier of boss.copies) {
        if (earlier === entry) break;

        if (!earlier.duplicate && earlier.final?.result.status === "delivered") recordCopy(wins, earlier, earlier.final.result.decision.winner);
      }

      const was = entry.final;
      const { result } = select(entry, boss, this.books, wins.get(entry.drop.itemId) ?? new Map(), entry.fallbackAt);

      if (result.status !== "pending" || was?.result.status !== "delivered" || result.decision.winner !== was.result.decision.winner) {
        throw new Error(`The saved order changed the winner of ${entry.drop.slotKey}`);
      }

      book(this.books.seasons, result.decision);
      entry.booked = ++this.bookings;
      entry.final = entry.current = { result: { status: "delivered", decision: result.decision }, excluded: was.excluded };
    }
  }

  target(source: Boss | undefined, slotKey: string): Boss | undefined {
    if (source && source.availability !== "scheduled") return source;

    if (source?.assigned.some((entry) => entry.slotKey === slotKey)) return source;

    return this.seenCopies.get(slotKey) ?? (source?.copies.some(({ drop }) => drop.slotKey === slotKey)
      ? source : this.bosses.find(({ copies }) => copies.some(({ drop, duplicate }) => !duplicate && drop.slotKey === slotKey)));
  }

  act(raid: RaidState, boss: Boss | undefined, action: Action): Attempt["result"] {
    if (action.kind === "handoff") {
      if (!raid.session.scheduled || (boss && boss.availability !== "scheduled") ||
        !contains([raid.session.actual], action.at) || action.at < raid.at) return "out-of-order";
      const officer = raid.raiders.get(action.to);

      if (action.from !== raid.writer || !raid.session.officers.includes(action.to) ||
        !officer || !contains(officer.group, action.at) || !contains(officer.online, action.at)) return "invalid-handoff";
      raid.writer = action.to;
      raid.at = action.at;

      return "accepted";
    }

    if (action.by !== raid.writer || !raid.session.officers.includes(action.by)) return "wrong-writer";
    const assigned = boss?.assigned.find(({ slotKey }) => slotKey === action.slotKey);

    if (boss && assigned) return this.giveAssigned(raid, boss, assigned, action);
    const copy = boss?.copies.find(({ drop }) => drop.slotKey === action.slotKey);

    if (!boss || !copy || !raid.session.scheduled || boss.availability !== "scheduled" || !boss.ordered) return "out-of-order";
    const saved = copy.final?.result;

    if (saved?.status === "delivered" && (action.kind === "give-selected" ||
      (action.kind === "given" && saved.decision.winner === action.to))) return "duplicate";

    if (action.at < raid.at || !contains([raid.session.actual], action.at)) return "out-of-order";

    if (action.kind === "override") return "preference";

    if (action.kind === "proxy") {
      const player = raid.raiders.get(action.member);

      if (boss.raid !== raid || copy.duplicate || action.at < boss.batch.openedAt || action.at >= boss.closedAt ||
        !player || player.hasAddon || !contains(player.group, boss.batch.openedAt)) return "invalid-proxy";
      copy.entries.set(action.member, { member: action.member, source: "lm_proxy", choice: action.choice, at: action.at });
      raid.at = action.at;

      return "accepted";
    }

    if (action.at < boss.closedAt || !this.bosses.includes(boss)) return "out-of-order";

    if (saved?.status === "delivered" && action.kind === "given") {
      return this.wrongRecipient(raid, boss, action, saved.decision.winner);
    }

    if (saved?.status === "delivered" && action.kind === "correction") {
      const prior = copy.entries.get(action.member);

      if (!prior || prior.choice === "pass" || action.revision <= copy.revision) return "invalid-correction";

      if (boss.incidents.some((incident) => "kind" in incident && incident.kind === "correction-after-delivery" && incident.slotKey === action.slotKey &&
        incident.at === action.at && incident.by === action.by && incident.member === action.member &&
        incident.reason === action.reason)) return "duplicate";

      boss.incidents.push({
        kind: "correction-after-delivery", slotKey: action.slotKey, itemId: copy.drop.itemId, award: saved.decision,
        from: saved.decision.winner, to: saved.decision.winner, member: action.member, reason: action.reason,
        by: action.by, at: action.at, resolution: null,
      });
      raid.at = action.at;

      return "correction-incident";
    }

    if (action.kind === "dispose") {
      if ((copy.current.result.status !== "unclaimed" && copy.current.result.status !== "undelivered") || copy.disposition) return "out-of-order";
      copy.disposition = action.disposition;
      copy.final = copy.current;
    } else {
      if (copy.final) return action.kind === "correction" ? "invalid-correction" : "out-of-order";

      if (action.kind === "correction") {
        const original = copy.entries.get(action.member);

        if (copy.conflict || !original || original.choice === "pass" || action.revision <= copy.revision) return "invalid-correction";
        copy.revision = action.revision;
        copy.entries.set(action.member, { ...original, choice: "pass", source: "correction", at: action.at, reason: action.reason });
      } else if (action.kind === "map-season") {
        if (this.books.seasons.has(copy.drop.season) || !this.books.seasons.has(action.season)) return "invalid-mapping";
        this.variantSeasons.set(copy.drop.itemId, action.season);

        for (const report of this.bosses) {
          for (const entry of report.copies) this.applyMapping(entry);
        }
      } else if (action.kind === "undelivered") {
        const { status } = copy.current.result;

        if (status !== "pending" && status !== "conflict") return "out-of-order";

        if (copy.conflict && "actual" in copy.conflict) return "out-of-order";
        copy.final = copy.current = { result: { slotKey: action.slotKey, status: "undelivered" }, excluded: copy.current.excluded };
      } else {
        const { result } = copy.current;

        if (copy.conflict && "actual" in copy.conflict && action.kind === "given" && action.to !== copy.conflict.expected) {
          return this.wrongRecipient(raid, boss, action, copy.conflict.expected, copy);
        }

        if (result.status !== "pending") return "out-of-order";

        if (action.kind === "failed-delivery") return "failed-delivery";

        if (action.kind === "given" && action.to !== result.decision.winner) {
          return this.wrongRecipient(raid, boss, action, result.decision.winner, copy);
        }

        const recipient = raid.raiders.get(result.decision.winner);
        const character = boss.raid.raiders.get(result.decision.winner)?.character;

        if (!recipient || recipient.character !== character || !contains(recipient.group, action.at)) return "recipient-left";

        if (!contains(recipient.online, action.at)) return "offline";

        this.refresh();
        const confirmed = copy.current.result;

        if (confirmed.status !== "pending") throw new Error(`Delivery changed for ${action.slotKey}`);
        const { decision } = confirmed;

        if (action.kind === "given" && action.checkpointTurn !== undefined) {
          const expectedTurn = decision.changes[0]?.before.turn;

          if (expectedTurn === undefined) throw new Error(`Missing turn for ${action.slotKey}`);

          if (expectedTurn !== action.checkpointTurn) {
            const incident = { slotKey: action.slotKey, member: decision.winner, expectedTurn, reportedTurn: action.checkpointTurn,
              by: action.by, at: action.at,
            };

            copy.conflict = incident;
            boss.incidents.push(incident);
            raid.at = action.at;
            this.refresh();

            return "turn-mismatch";
          }
        }

        const later = this.deliveredAfter(boss, copy, decision.season);
        this.unbookLater(later, this.books.seasons);
        book(this.books.seasons, decision);
        copy.booked = ++this.bookings;
        this.deliveredIn.add(confirmed.decision.season);

        for (const earlier of boss.copies) {
          if (earlier === copy) break;

          if (earlier.current.result.status === "unclaimed") earlier.final = earlier.current;
        }

        copy.final = copy.current = { result: { status: "delivered", decision: confirmed.decision }, excluded: copy.current.excluded };
        this.rebookLater(later);
      }
    }

    raid.at = action.at;
    this.refresh();

    return "accepted";
  }

  giveAssigned(raid: RaidState, boss: Boss, assigned: AssignedCopy, action: Action): Attempt["result"] {
    if (action.kind !== "given") return "out-of-order";

    if (assigned.delivered || assigned.wrongRecipient) return "duplicate";

    if (!raid.session.scheduled || boss.availability !== "scheduled" || action.at < raid.at || !contains([raid.session.actual], action.at)) return "out-of-order";

    if (action.at < boss.batch.openedAt) return "out-of-order";

    if (action.to !== assigned.member) {
      assigned.wrongRecipient = true;

      return this.wrongRecipient(raid, boss, action, assigned.member);
    }

    const recipient = raid.raiders.get(assigned.member);

    if (!recipient || !contains(recipient.group, action.at)) return "recipient-left";

    if (!contains(recipient.online, action.at)) return "offline";
    assigned.delivered = true;
    raid.at = action.at;

    return "accepted";
  }

  applyMapping(copy: Copy): void {
    const season = this.variantSeasons.get(copy.drop.itemId);

    if (season !== undefined && !this.books.seasons.has(copy.drop.season)) copy.drop = { ...copy.drop, season };
  }

  wrongRecipient(raid: RaidState, boss: Boss, action: Extract<Action, { kind: "given" }>, expected: string, copy?: Copy): Attempt["result"] {
    const incident = { slotKey: action.slotKey, expected, actual: action.to, by: action.by, at: action.at };

    if (boss.incidents.some((entry) =>
      "actual" in entry && entry.slotKey === incident.slotKey && entry.actual === incident.actual && entry.by === incident.by && entry.at === incident.at)) return "duplicate";

    if (copy) copy.conflict = incident;
    boss.incidents.push(incident);
    raid.at = action.at;
    this.refresh();

    return "wrong-recipient";
  }

  pendingSeason(season: string): boolean {
    return this.bosses.some(({ copies, availability, issues }) => availability === "scheduled" && issues.length === 0 &&
      copies.some(({ drop, duplicate, current, conflict }) => !duplicate && drop.season === season &&
        (current.result.status === "pending" || (current.result.status === "conflict" && !(conflict && ("actual" in conflict || ("kind" in conflict && conflict.kind === "closed-season")))) || current.result.status === "blocked")));
  }
}

function sharesClaimant(left: Pending, right: Pending): boolean {
  return left.season === right.season && left.ledger === right.ledger &&
    left.selected.some((member) => right.selected.includes(member));
}

function report(boss: Boss): BatchResult | undefined {
  const copies = boss.copies.filter((copy) => !copy.duplicate);

  if (copies.length === 0 && boss.copies.length > 0 && boss.assigned.length === 0) return undefined;

  return {
    id: boss.batch.id, order: boss.ordered ? copies.map(({ drop }) => drop.slotKey) : [],
    closedAt: boss.closedAt, closedBy: boss.closedBy, incidents: boss.incidents, assigned: boss.assigned.map((entry) => ({ ...entry })),
    dispositions: copies.flatMap(({ drop, disposition }) => disposition ? [{ slotKey: drop.slotKey, disposition }] : []),
    initialPreview: copies.map(({ preview }) => preview), copies: copies.map(({ current }) => current.result),
    claims: copies.map(({ drop, entries, revision, locked, current }) => ({
      slotKey: drop.slotKey, locked, entries: [...entries.values()], revision, excluded: current.excluded,
    })),
    attempts: boss.attempts, issues: boss.issues,
  };
}

type RaidEvent =
  | { readonly kind: "close"; readonly at: number; readonly boss: Boss }
  | { readonly kind: "departure"; readonly at: number }
  | { readonly kind: "action"; readonly at: number; readonly boss?: Boss; readonly action: Action };

function actionEvents(actions: readonly Action[], boss?: Boss): RaidEvent[] {
  let at = Number.NEGATIVE_INFINITY;

  return actions.map((action) => {
    at = Math.max(at, action.at);

    return boss ? { kind: "action", at, boss, action } : { kind: "action", at, action };
  });
}

function inherit(season: Season, id: string): Season {
  function copy(ledger: Ledger): LedgerRow[] {
    return season.ledgers[ledger].toSorted(comparePriority).map(({ member }, index) => ({
      member, credit: credit(0n), turn: index + 1,
    }));
  }

  return { id, ledgers: { ordinary: copy("ordinary"), prized: copy("prized"), offspec: copy("offspec") } };
}

export function firstSeason(draw: NonNullable<Scenario["firstDraw"]>): Season {
  function ladder(ledger: Ledger): LedgerRow[] {
    return draw.roster.map((member) => ({
      member, key: createHash("sha256").update(`${draw.seed}:${ledger}:${member}`).digest("hex"),
    })).sort((left, right) => {
      if (left.key !== right.key) return left.key < right.key ? -1 : 1;

      return Buffer.compare(Buffer.from(left.member), Buffer.from(right.member));
    }).map(({ member }, index) => ({ member, turn: index + 1, credit: credit(0n) }));
  }

  return { id: draw.season, ledgers: { ordinary: ladder("ordinary"), prized: ladder("prized"), offspec: ladder("offspec") } };
}

export function retainedEvents<T extends { readonly acknowledgedAt?: number | undefined }>(events: readonly T[], now: number): readonly T[] {
  return events.filter(({ acknowledgedAt }) => acknowledgedAt === undefined || now - acknowledgedAt < 30 * 86_400);
}

export function simulate(scenario: Scenario, shuffle?: BatchOrder) {
  const members = scenario.members.toSorted((left, right) => left.joinedAt - right.joinedAt ||
    (left.id < right.id ? -1 : Number(left.id > right.id)));

  const seasons = new Map(scenario.seasons.map((season) => [season.id, season]));

  if (scenario.firstDraw && !seasons.has(scenario.firstDraw.season)) {
    seasons.set(scenario.firstDraw.season, firstSeason(scenario.firstDraw));
  }

  const books: Books = {
    members, seasons, openSeason: scenario.openSeason ?? [...seasons.keys()].at(-1),
    joined: new Map(members.map(({ id, joinedAt }) => [id, joinedAt])),
  };

  const allocation = new Allocations(books);
  const history = new Map(members.map((member) => [member.id, new Set(member.creditedRaids)]));
  const completed = new Set<string>();
  const raids = [];
  const snapshots: Snapshot[] = [];
  const saved = new Map<string, SavedSnapshot>();

  function snapshot(step: Transition, at: number): Snapshot {
    enroll(books, at);
    const previous = saved.get(step.to);

    if (previous && step.correctedClosing && allocation.deliveredIn.has(step.to)) {
      return { transition: step, status: "incident" };
    }

    const source = step.correctedClosing ?? seasons.get(step.from);

    const canSave = previous ? step.correctedClosing && previous.source.id === step.from &&
      step.version > previous.transition.version : !step.correctedClosing && !seasons.has(step.to);

    if (!source || source.id !== step.from || !canSave) return { transition: step, status: "unresolved" };

    if (allocation.pendingSeason(step.from)) return { transition: step, status: "waiting" };

    const target = inherit(source, step.to);
    seasons.set(target.id, target);

    if (!previous) books.openSeason = target.id;

    const record: SavedSnapshot = {
      transition: step, status: "saved", boundaryAt: previous?.boundaryAt ?? at, source, target,
    };

    saved.set(step.to, record);
    enroll(books, at);
    allocation.refresh();

    return record;
  }

  function resumeSnapshots(at: number): void {
    for (const [index, pending] of snapshots.entries()) {
      if (pending.status === "waiting" && !allocation.pendingSeason(pending.transition.from)) {
        snapshots[index] = snapshot(pending.transition, at);
      }
    }
  }

  for (const step of scenario.steps) {
    if (step.kind === "transition") {
      snapshots.push(snapshot(step, step.at));
      continue;
    }

    const qualified = new Set(members.flatMap(({ id }) => (history.get(id)?.size ?? 0) >= 6 ? [id] : []));
    const characters = new Map<string, Raider[]>();

    for (const player of step.raiders) {
      const alts = characters.get(player.member) ?? [];
      alts.push(player);
      characters.set(player.member, alts);
    }

    const raiders = new Map<string, Raider>();

    for (const [member, [primary]] of characters) {
      if (primary) raiders.set(member, primary);
    }

    if (step.scheduled) enroll(books, step.scheduled[0]);
    const state: RaidState = { session: step, raiders, qualified, openSeason: books.openSeason, writer: step.writer, at: step.actual[0], ended: false };
    const bosses = step.batches.map((batch) => prepare(batch, state, shuffle));
    const events: RaidEvent[] = [...actionEvents(step.actions ?? [])];

    for (const { group } of raiders.values()) {
      for (const [, end] of group) {
        if (end < step.actual[1] && !contains(group, end)) events.push({ kind: "departure", at: end });
      }
    }

    for (const boss of bosses) {
      events.push({ kind: "close", at: boss.closedAt, boss }, ...actionEvents(boss.batch.actions, boss));
    }

    events.sort((left, right) => left.at - right.at || Number(right.kind === "close") - Number(left.kind === "close"));

    for (const event of events) {
      if (event.kind === "close") {
        state.at = Math.max(state.at, event.at);

        allocation.close(event.boss);
      } else if (event.kind === "departure") {
        state.at = Math.max(state.at, event.at);
        allocation.refresh();
      } else {
        const { action } = event;
        const source = event.boss;
        const target = action.kind === "handoff" ? source : allocation.target(source, action.slotKey);

        if (source && target && source !== target && action.kind !== "handoff" && action.kind !== "given" && action.kind !== "give-selected" &&
          source.copies.some(({ drop }) => drop.slotKey === action.slotKey)) continue;

        if (action.kind === "handoff" && source?.availability === "scheduled" && source.copies.length > 0 && source.copies.every(({ drop }) =>
          allocation.seenCopies.has(drop.slotKey) && allocation.seenCopies.get(drop.slotKey) !== source)) continue;
        const result = allocation.act(state, target, action);
        target?.attempts.push({ action, result });

        if (result === "accepted" && !step.scheduled) resumeSnapshots(action.at);
      }
    }

    if (step.completed && step.scheduled) {
      state.ended = true;
      allocation.refresh();
    }

    if (step.scheduled) enroll(books, step.actual[1]);

    if (step.completed && step.scheduled) resumeSnapshots(step.actual[1]);

    const creditRaid = step.completed && !completed.has(step.id);

    const attendanceRows = [...characters].map(([member, alts]) => {
      const seconds = attendance(step, alts);
      const sessions = history.get(member);

      if (creditRaid && seconds >= 60 * 60) sessions?.add(step.id);

      return { member, seconds, credited: sessions?.has(step.id) ?? false };
    });

    if (step.completed) completed.add(step.id);
    raids.push({ state, bosses, attendanceRows });
  }

  return {
    openSeason: books.openSeason,
    seasons: [...seasons.values()], history: [...history].map(([member, raids]) => ({ member, raids: [...raids] })),
    raids: raids.map(({ state, bosses, attendanceRows }) => ({
      id: state.session.id, qualified: [...state.qualified], attendance: attendanceRows, writer: state.writer,
      batches: bosses.flatMap((boss) => {
        const saved = report(boss);

        return saved ? [saved] : [];
      }),
    })),
    snapshots,
  };
}
