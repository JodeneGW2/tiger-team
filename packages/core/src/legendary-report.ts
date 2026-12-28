import { compareText } from "./name-fold.ts";
import type { CopyKey } from "./legendary-walk.ts";

export interface ChainPackage {
  readonly raidId: number;
  readonly snapshotId: string;
  readonly minWriterVersion: string;
}

export interface WriterBinding {
  readonly raidId: number;
  readonly snapshotId: string;
  readonly dataSchema: number;
  readonly addonVersion: string;
}

export function meetsWriterVersion(version: string, minimum: string) {
  const release = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u;

  if (!release.test(version) || !release.test(minimum)) return false;
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const [minMajor = 0, minMinor = 0, minPatch = 0] = minimum.split(".").map(Number);

  return (major - minMajor || minor - minMinor || patch - minPatch) >= 0;
}

export function canWriteChainRaid(chain: ChainPackage, binding: WriterBinding | undefined) {
  return binding?.raidId === chain.raidId && binding.snapshotId === chain.snapshotId &&
    binding.dataSchema === 3 && meetsWriterVersion(binding.addonVersion, chain.minWriterVersion);
}

interface Handoff {
  readonly from: string | null;
  readonly lastSeen: number;
}

type ReportContent =
  | { readonly kind: "loot_seen"; readonly copies: readonly CopyKey[] }
  | { readonly kind: "handoff"; readonly handoff: Handoff & { readonly namedPrior?: boolean | undefined } }
  | { readonly kind: "raid_end"; readonly final: number; readonly copies: readonly CopyKey[]; readonly handoffs: readonly (Handoff & { readonly to: string })[] }
  | { readonly kind: "raid_event" | "roster" | "delivery" };

export interface ReportEvent {
  readonly raidId: number;
  readonly installId: string;
  readonly seq: number;
  readonly rseq: number;
  readonly at: number;
  readonly contentKey: string;
  readonly validation: "accepted" | "refused";
  readonly content: ReportContent;
}

export interface LostWriter {
  readonly installId: string;
  readonly at: number;
  readonly reason: string;
}

interface ReportInput {
  readonly chain: ChainPackage;
  readonly bindings: ReadonlyMap<string, WriterBinding>;
  readonly events: readonly ReportEvent[];
  readonly lost: readonly LostWriter[];
  readonly evidenceDeadline: number;
}

export interface WriterGap {
  readonly installId: string;
  readonly through: number;
  readonly unknownTail: boolean;
  readonly missing: readonly (readonly [number, number])[];
  readonly lost: boolean;
}

function missingRanges(sequences: readonly number[], through: number) {
  const ranges: [number, number][] = [];
  let next = 1;

  for (const number of sequences.toSorted((a, b) => a - b)) {
    if (number > through) break;

    if (number > next) ranges.push([next, number - 1]);
    next = number + 1;
  }

  if (next <= through) ranges.push([next, through]);

  return ranges;
}

export function foldLegendaryReport(input: ReportInput) {
  const { chain, bindings, events, lost, evidenceDeadline } = input;
  const eligible = (install: string) => canWriteChainRaid(chain, bindings.get(install));
  const byInstall = new Map<string, Map<number, ReportEvent[]>>();

  for (const event of events) {
    if (event.raidId !== chain.raidId || !eligible(event.installId) || !Number.isSafeInteger(event.rseq) || event.rseq < 1) continue;
    const numbers = byInstall.get(event.installId) ?? new Map<number, ReportEvent[]>();
    const copies = numbers.get(event.rseq) ?? [];
    copies.push(event);
    numbers.set(event.rseq, copies);
    byInstall.set(event.installId, numbers);
  }

  const accepted: ReportEvent[] = [];
  const conflicts: { installId: string; rseq: number }[] = [];

  for (const [installId, numbers] of byInstall) {
    for (const [rseq, rows] of numbers) {
      const first = rows[0];

      if (!first) continue;

      if (rows.some(row => row.seq !== first.seq || row.at !== first.at || row.contentKey !== first.contentKey)) {
        conflicts.push({ installId, rseq });
      } else {
        const row = rows.find(event => event.validation === "accepted");

        if (row) accepted.push(row);
      }
    }
  }

  conflicts.sort((a, b) => compareText(a.installId, b.installId) || a.rseq - b.rseq);

  const finals = new Map<string, number>();

  for (const event of accepted) {
    if (event.content.kind === "raid_end" && event.content.final === event.rseq) {
      finals.set(event.installId, Math.min(finals.get(event.installId) ?? event.rseq, event.rseq));
    }
  }

  const afterEnd = (event: ReportEvent) => event.rseq > (finals.get(event.installId) ?? Number.POSITIVE_INFINITY);
  const afterEndEvents = accepted.filter(afterEnd).toSorted((a, b) => compareText(a.installId, b.installId) || a.rseq - b.rseq);

  const ordered = accepted.filter(event => !afterEnd(event)).toSorted((a, b) =>
    a.at - b.at || compareText(a.installId, b.installId) || a.seq - b.seq || a.rseq - b.rseq);

  const history: string[] = [];
  const writerStarts: { readonly installId: string; readonly seq: number; readonly at: number; readonly rseq: number; through?: number; throughAt?: number }[] = [];
  const minimums = new Map<string, number>();
  const observedInstalls = new Set(byInstall.keys());
  const witnessedEdges = new Map<string, Set<string>>();
  const witnessedTrails: string[][] = [];
  let badHandoff = false;

  const addWriter = (event: Pick<ReportEvent, "installId" | "seq" | "at" | "rseq">) => {
    history.push(event.installId);
    writerStarts.push({ installId: event.installId, seq: event.seq, at: event.at, rseq: event.rseq });
  };

  const minimum = (install: string, lastSeen: number) => {
    minimums.set(install, Math.max(minimums.get(install) ?? 0, lastSeen));
  };

  for (const event of ordered) {
    if (event.content.kind !== "raid_end" || event.content.final !== event.rseq) continue;
    let trail: string[] | undefined;

    for (const { from, to, lastSeen } of event.content.handoffs) {
      if (from === null || from === to || !eligible(from) || !eligible(to)) continue;
      const next = witnessedEdges.get(from) ?? new Set<string>();
      next.add(to);
      witnessedEdges.set(from, next);

      if (trail?.at(-1) === from) trail.push(to);
      else {
        trail = [from, to];
        witnessedTrails.push(trail);
      }

      observedInstalls.add(from);
      observedInstalls.add(to);
      minimum(from, lastSeen);
    }
  }

  function witnessedPath(from: string, to: string) {
    let best: { path: string[]; overlap: number } | undefined;

    for (const trail of witnessedTrails) {
      const end = trail.findLastIndex((install, index) => install === from && trail[index + 1] === to);

      if (end < 0) continue;

      if (history.length === 0) {
        const path = trail.slice(0, end + 1);

        if (best === undefined || path.length > best.path.length) best = { path, overlap: 0 };
        continue;
      }

      for (let index = 0; index <= end; index++) {
        let overlap = 0;

        while (index - overlap >= 0 && history.length > overlap &&
          trail[index - overlap] === history[history.length - 1 - overlap]) overlap++;

        if (overlap === 0) continue;
        const path = trail.slice(index + 1, end + 1);

        if (best === undefined || overlap > best.overlap || (overlap === best.overlap && path.length > best.path.length)) {
          best = { path, overlap };
        }
      }
    }

    if (best !== undefined) return best.path;
    const current = history.at(-1);

    if (current === undefined) return [from];
    const paths = [[current]];
    const visited = new Set([current]);

    for (const path of paths) {
      const last = path.at(-1);

      if (last === from) return path.slice(1);

      if (last === undefined) continue;

      for (const next of witnessedEdges.get(last) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        paths.push([...path, next]);
      }
    }

    return null;
  }

  const handoffs = ordered.flatMap(event => event.content.kind === "handoff" ? [{ event, ...event.content.handoff }] : []);

  const firstWindows = ordered.filter(event => event.content.kind === "loot_seen" &&
    !handoffs.some(start => start.event.installId === event.installId && start.event.rseq <= event.rseq));

  const firstWindow = firstWindows[0];

  const replacedByInitial = firstWindow !== undefined && handoffs.some(start => start.from === null &&
    (start.event.installId === firstWindow.installId || (start.namedPrior !== true && start.event.at <= firstWindow.at)));

  if (firstWindow && !replacedByInitial) addWriter({ ...firstWindow, seq: 0, rseq: 0 });

  while (handoffs.length > 0) {
    const ready = handoffs.findIndex(({ event, from, lastSeen }) => !handoffs.some(other =>
      (other.event.installId === event.installId && other.event.rseq < event.rseq) ||
      (other.event.installId === from && other.event.rseq <= lastSeen)));

    const start = handoffs.splice(ready < 0 ? 0 : ready, 1)[0];

    if (!start) break;
    const { event, from, lastSeen } = start;
    const current = history.at(-1);

    if (from === null) {
      if (current === undefined) addWriter(event);
      else badHandoff = true;
      continue;
    }

    if (from === event.installId || !eligible(from)) {
      badHandoff = true;
      continue;
    }

    minimum(from, lastSeen);

    const path = witnessedPath(from, event.installId);

    if (path === null) {
      badHandoff = true;
      continue;
    }

    for (const missing of path) addWriter({ installId: missing, seq: 0, rseq: 0, at: current === undefined ? 0 : event.at });
    const prior = writerStarts.at(-1);

    if (prior !== undefined) {
      const priorEnd = ordered.find(event => event.installId === from && event.content.kind === "raid_end" &&
        event.content.handoffs.some(edge => edge.from === from && edge.to === start.event.installId));

      const preLoot = ordered.filter(event => event.installId === from);

      const onlyPrelude = preLoot.every(event => event.content.kind === "roster" ||
        (event.content.kind === "handoff" && event.content.handoff.from === null));

      if (lastSeen > 0 || onlyPrelude) prior.through = priorEnd?.rseq ?? Math.max(lastSeen,
        ...(onlyPrelude ? preLoot.map(event => event.rseq) : []));
      else prior.throughAt = event.at;
    }

    addWriter(event);
  }

  if (history.length === 0) {
    const zero = ordered.find(event => event.content.kind === "raid_end" && event.content.final === event.rseq && event.content.copies.length === 0);

    if (zero) addWriter({ ...zero, seq: 0, rseq: 0, at: 0 });
  }

  const writers = new Set(history);
  const gaps: WriterGap[] = [];
  const observed = new Set<CopyKey>();
  const declared = new Set<CopyKey>();
  const observedByComplete = new Set<CopyKey>();

  let incomplete = writers.size === 0 || badHandoff || conflicts.length > 0 ||
    afterEndEvents.some(event => event.content.kind === "raid_end");

  for (const installId of new Set([...writers, ...[...observedInstalls].sort(compareText)])) {
    const own = ordered.filter(event => event.installId === installId);
    const ends = own.filter(event => event.content.kind === "raid_end");
    const end = ends[0];
    const maxSeen = Math.max(minimums.get(installId) ?? 0, ...own.map(event => event.rseq));

    const lastTerm = writerStarts.findLast(start => start.installId === installId);

    const final = end?.content.kind === "raid_end" && end.content.final === end.rseq && end.rseq >= maxSeen
      ? end.content.final : ends.length === 0 && lastTerm?.through !== undefined &&
        own.every(event => event.rseq <= (lastTerm.through ?? 0) || event.content.kind === "delivery") ? lastTerm.through : null;

    const through = final ?? maxSeen;
    const missing = missingRanges(own.map(event => event.rseq), through);
    const complete = writers.has(installId) && ends.length <= 1 && final !== null && missing.length === 0;

    if (ends.length > 1 || (ends.length === 1 && final === null)) incomplete = true;

    if (!complete) {
      const closed = lost.some(row => row.installId === installId && row.at > evidenceDeadline && row.reason.trim().length > 0);

      if (!closed || !writers.has(installId)) incomplete = true;
      gaps.push({ installId, through, unknownTail: end === undefined || final === null, missing, lost: closed });
    }

    for (const event of own) {
      if (event.content.kind === "loot_seen") {
        for (const key of event.content.copies) {
          observed.add(key);

          if (complete) observedByComplete.add(key);
        }
      }

      if (event.content.kind === "raid_end") {
        for (const key of event.content.copies) declared.add(key);
      }
    }
  }

  if ([...observedByComplete].some(key => !declared.has(key)) ||
    (gaps.length === 0 && ([...declared].some(key => !observed.has(key)) || [...observed].some(key => !declared.has(key))))) incomplete = true;

  return {
    kind: incomplete ? "incomplete" as const : gaps.length > 0 ? "reported_with_gap" as const : "reconciled" as const,
    history,
    writerStarts,
    gaps,
    conflicts,
    afterEnd: afterEndEvents.filter(event => writers.has(event.installId) && event.content.kind !== "delivery"),
    lateDeliveries: afterEndEvents.filter(event => writers.has(event.installId) && event.content.kind === "delivery"),
  };
}
