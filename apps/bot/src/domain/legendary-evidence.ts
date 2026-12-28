import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { canWriteChainRaid, foldLegendaryReport, type ChainPackage, type ReportEvent, type WriterBinding } from "@tiger/core/legendary-report";
import { handoffAllowedByRosters, indexCharacters, parseEventContent, type CharacterIndex, type EventContent, type HandoffRoster } from "./addon-events.ts";
import { foldName } from "../stores/addon-wire.ts";
import { RAID_UPLOAD_SECONDS } from "../stores/quartermaster-store.ts";
import type { ChainSnapshot } from "./legendary-snapshot.ts";
import { D1Failed } from "../stores/d1.ts";
import { LegendaryEvidenceStore, LegendaryEvidenceStoreError, type EvidenceUploadRow } from "../stores/legendary-evidence-store.ts";

export interface LegendaryEvent extends EvidenceUploadRow {
  readonly id: string;
  readonly installId: string;
  readonly memberId: string;
  readonly linkedOfficer: boolean;
  readonly receivedAt: number;
  readonly content: EventContent | null;
  readonly hasPackage: boolean;
  readonly eligible: boolean;
  readonly membersByName: Readonly<Record<string, string>>;
}

export type LegendaryUploadBatch = {
  readonly installId: string;
  readonly memberId: string;
  readonly linkedOfficer: boolean;
  readonly importedBy?: string | null;
  readonly events: readonly EvidenceUploadRow[];
};

const mapEvidenceError = (error: D1Failed): D1Failed =>
  error.cause instanceof LegendaryEvidenceStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const decodeMemberNames = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

export function resolveLegendaryEventMembers(content: EventContent | null, people: CharacterIndex) {
  const names = content === null
    ? []
    : Match.value(content).pipe(
      Match.discriminators("kind")({
        given: current => [current.to],
        handoff: current => current.from == null ? [current.to] : [current.to, current.from],
        roster: current => current.members.map(row => row.name),
        award: current => [...(current.winner == null ? [] : [current.winner]), ...current.claimants.map(row => row.name)],
        claims: current => current.entries.map(row => row.name),
      }),
      Match.orElse(() => []),
    );

  return JSON.stringify(Object.fromEntries(names.flatMap(name => {
    const member = people.resolve(name) ?? (content?.kind === "given" ? people.resolve(name.split("-")[0] ?? "") : null);

    return member === null ? [] : [[foldName(name), member.memberId]];
  })));
}

export function legendaryEventMember(event: LegendaryEvent, name: string) {
  const key = foldName(name);

  return Object.hasOwn(event.membersByName, key) ? event.membersByName[key] : undefined;
}

export function legendaryUploadCharacters(): Effect.Effect<CharacterIndex, D1Failed, LegendaryEvidenceStore> {
  return Effect.flatMap(LegendaryEvidenceStore, store => store.readUploadCharacters()).pipe(
    Effect.mapError(mapEvidenceError),
    Effect.map(indexCharacters),
  );
}

type HandoffPrior =
  | { readonly kind: "initial"; readonly namedPrior: boolean }
  | { readonly kind: "install"; readonly installId: string }
  | { readonly kind: "invalid" };

function reportContent(event: LegendaryEvent, chainIDs: ReadonlySet<number>, prior?: HandoffPrior): ReportEvent["content"] {
  const { content } = event;

  if (content === null) return { kind: "raid_event" };

  return Match.value(content).pipe(
    Match.withReturnType<ReportEvent["content"]>(),
    Match.discriminators("kind")({
      loot_seen: current => ({ kind: "loot_seen", copies: current.items.flatMap(item => chainIDs.has(item.item_id) && item.copy_key !== undefined ? [item.copy_key] : []) }),
      handoff: current => prior?.kind === "install"
        ? { kind: "handoff", handoff: { from: prior.installId, lastSeen: current.last_rseq ?? 0 } }
        : { kind: "handoff", handoff: { from: null, lastSeen: current.last_rseq ?? 0, namedPrior: current.from != null } },
      raid_end: current => ({
        kind: "raid_end", final: current.final_rseq, copies: current.copies,
        handoffs: current.handoffs.map(row => ({ from: row.from_install_id, to: row.to_install_id, lastSeen: row.last_rseq })),
      }),
      given: current => ({ kind: current.how === "manual_unclaimed" ? "raid_event" : "delivery" }),
      roster: () => ({ kind: "roster" }),
    }),
    Match.orElse(() => ({ kind: "raid_event" })),
  );
}

export function legendaryEventKey(event: Pick<EvidenceUploadRow, "seq" | "at" | "kind" | "payload">) {
  return JSON.stringify([event.seq, event.at, event.kind, event.payload]);
}

export function readLegendaryEvidence(
  raidId: number, snapshot: ChainSnapshot,
  upload?: LegendaryUploadBatch,
) {
  return Effect.gen(function* () {
    const chain: ChainPackage = { raidId, snapshotId: snapshot.snapshot.id, minWriterVersion: snapshot.min_writer_version };

    const { raid, packages, rows, conflicts, records, activeInstall, bench } = yield* Effect.flatMap(
      LegendaryEvidenceStore,
      store => store.readEvidence(raidId, upload?.installId),
    ).pipe(Effect.mapError(mapEvidenceError));

  const chainIDs = new Set(snapshot.chains.map(row => row.precursor_id));
  const bindings = new Map<string, WriterBinding>();
  const own = new Map<string, string>();
  const packageFor = new Map<string, WriterBinding & { readonly boundAt: number }>();

  for (const row of packages) {
    const binding = { raidId: row.raid_id, snapshotId: row.snapshot_id, dataSchema: row.data_schema, addonVersion: row.addon_version, boundAt: Date.parse(row.bound_at) / 1000 };

    if (!canWriteChainRaid(chain, binding)) continue;
    bindings.set(row.install_id, binding);
    own.set(row.install_id, row.member_id);
    packageFor.set(JSON.stringify([row.install_id, row.package_id]), binding);
  }

  const normalize = (event: EvidenceUploadRow, id: string, installId: string, memberId: string, linkedOfficer: boolean): LegendaryEvent => {
    const content = event.valid === 1 ? parseEventContent(event.payload) : null;
    const receivedAt = event.received_at === undefined ? Number.POSITIVE_INFINITY : Date.parse(event.received_at) / 1000;
    const bound = packageFor.get(JSON.stringify([installId, event.package_id]));
    const hasPackage = bound !== undefined && bound.boundAt <= receivedAt;
    const eligible = content?.snapshot_id === chain.snapshotId && event.rseq != null && hasPackage;
    const membersByName = event.qm_members_by_name == null ? {} : decodeMemberNames(JSON.parse(event.qm_members_by_name));

    return { ...event, id, installId, memberId, linkedOfficer, content, hasPackage, eligible, receivedAt, membersByName };
  };

  const normal = rows.map(row => normalize(row, row.id, row.installId, row.memberId, row.officer === 1));
  const byID = new Map(normal.map(row => [row.id, row]));
  const disputed = [...conflicts];

  if (upload !== undefined && (activeInstall === null || activeInstall.member_id === upload.memberId)) {
    for (const event of upload.events) {
      const id = `${upload.installId}:${event.seq}`;
      const existing = byID.get(id);

      if (existing !== undefined) {
        const rseq = existing.rseq ?? event.rseq;

        if (rseq != null && (legendaryEventKey(event) !== legendaryEventKey(existing) ||
          (event.rseq != null && event.rseq !== existing.rseq))) {
          disputed.push({
            installId: upload.installId,
            seq: event.seq,
            rseq,
            at: event.at,
            kind: event.kind,
            payload: event.payload,
            imported_by: upload.importedBy ?? null,
          });
        }

        continue;
      }

      const added = normalize(event, id, upload.installId, upload.memberId, upload.linkedOfficer);
      normal.push(added);
      byID.set(id, added);
    }
  }

  normal.sort((a, b) => a.at - b.at || (a.installId < b.installId ? -1 : a.installId > b.installId ? 1 : 0) || a.seq - b.seq);

  const deadline = raid.end + RAID_UPLOAD_SECONDS;
  const handoffRosterIds = new Set<string>();
  const eligibleRosters: HandoffRoster[] = [];

  for (const roster of normal) {
    if (!roster.eligible || roster.content?.kind !== "roster" || roster.rseq == null || roster.receivedAt > deadline) continue;
    handoffRosterIds.add(roster.id);
    eligibleRosters.push({ installId: roster.installId, at: roster.at, seq: roster.seq, rseq: roster.rseq, members: roster.content.members });
  }

  const resolveHandoffPrior = (event: LegendaryEvent): HandoffPrior => {
    const content = event.content;

    if (content?.kind !== "handoff") return { kind: "invalid" };
    const fromInstall = content.from_install_id;

    if (fromInstall != null) {
      if (content.from == null || !own.has(fromInstall) || own.get(fromInstall) !== legendaryEventMember(event, content.from)) {
        return { kind: "invalid" };
      }

      return { kind: "install", installId: fromInstall };
    }

    if ((content.last_rseq ?? 0) !== 0 || content.chain_status != null || content.held_copy != null) {
      return { kind: "invalid" };
    }

    if (content.from == null) return { kind: "initial", namedPrior: false };
    const fromMember = legendaryEventMember(event, content.from);

    if (fromMember === undefined) return { kind: "initial", namedPrior: true };

    const matches = [...own.entries()].flatMap(([installId, memberId]) =>
      installId !== event.installId && memberId === fromMember ? [installId] : []);

    if (matches.length === 0) return { kind: "initial", namedPrior: true };

    if (matches.length === 1 && matches[0] !== undefined) return { kind: "install", installId: matches[0] };

    return { kind: "invalid" };
  };

  const validHandoff = (event: LegendaryEvent, prior: HandoffPrior) => {
    const content = event.content;

    if (content?.kind !== "handoff") return true;

    if (legendaryEventMember(event, content.to) !== event.memberId || prior.kind === "invalid") return false;

    return handoffAllowedByRosters(
      eligibleRosters,
      { raidStart: raid.start, installId: event.installId, at: event.at, rseq: event.rseq ?? undefined, to: content.to },
    );
  };

  const reportInstalls = new Set(normal.flatMap(event => {
    if (!event.eligible || event.content?.kind === "roster") return [];
    const { content } = event;

    if (content?.kind === "handoff") {
      const prior = resolveHandoffPrior(event);

      return prior.kind === "install" ? [event.installId, prior.installId] : [event.installId];
    }

    if (content?.kind === "raid_end") return [event.installId, ...content.handoffs.flatMap(row => row.from_install_id === null
      ? [row.to_install_id] : [row.from_install_id, row.to_install_id])];

    return [event.installId];
  }));

  const reports = normal.flatMap((event): ReportEvent[] => {
    if (event.rseq == null || !bindings.has(event.installId)) return [];

    if (event.content?.kind === "roster" && !reportInstalls.has(event.installId)) return [];
    const prior = event.content?.kind === "handoff" ? resolveHandoffPrior(event) : undefined;

    return [{
      raidId, installId: event.installId, seq: event.seq, at: event.at, rseq: event.rseq, contentKey: legendaryEventKey(event),
      validation: event.eligible && (prior === undefined || validHandoff(event, prior)) ? "accepted" : "refused",
      content: reportContent(event, chainIDs, prior),
    }];
  });

  for (const event of disputed) {
    if (event.rseq == null) continue;
    reports.push({
      raidId, installId: event.installId, seq: event.seq, at: event.at, rseq: event.rseq, contentKey: legendaryEventKey(event),
      validation: "refused", content: { kind: "raid_event" },
    });
  }

  const lost = records.flatMap(row => row.kind === "writer_lost" && row.evidence !== null && row.reason !== null ?
    [{ installId: row.evidence, at: Date.parse(row.at) / 1000, reason: row.reason }] : []);

  const verifiedReport = (invalid: ReadonlySet<string>) => foldLegendaryReport({ chain, bindings, lost, evidenceDeadline: deadline,
    events: reports.map(row => invalid.has(`${row.installId}:${row.seq}`) ? { ...row, validation: "refused" } : row) });

  const report = verifiedReport(new Set());
  const byInstallSeq = new Map(reports.map(row => [`${row.installId}:${row.seq}`, row]));
  const late = new Set(report.lateDeliveries.map(row => `${row.installId}:${row.seq}`));
  const bad = new Set(report.afterEnd.map(row => `${row.installId}:${row.seq}`));

  function accepted(event: LegendaryEvent) {
    return event.eligible && !bad.has(event.id) && byInstallSeq.get(event.id)?.validation === "accepted" &&
      !report.conflicts.some(row => row.installId === event.installId && row.rseq === event.rseq);
  }

  function afterTerm(start: (typeof report.writerStarts)[number], rseq: number, at: number) {
    return start.through !== undefined ? rseq > start.through : start.throughAt !== undefined && at > start.throughAt;
  }

  function sequenceTerm(event: LegendaryEvent) {
    const rseq = event.rseq;

    if (rseq == null) return 0;

    return report.writerStarts.findLastIndex(start => start.installId === event.installId &&
      start.rseq <= rseq && !afterTerm(start, rseq, event.at)) + 1;
  }

  function formerTerm(event: LegendaryEvent) {
    const rseq = event.rseq;

    return rseq == null ? 0 : report.writerStarts.findLastIndex(start => start.installId === event.installId &&
      afterTerm(start, rseq, event.at)) + 1;
  }

  function activeTerm(event: LegendaryEvent) {
    const term = sequenceTerm(event);

    if (term > 0) return term;
    const former = formerTerm(event);

    if (former > 0) return former + 1;

    return report.writerStarts.findLastIndex(start => start.at < event.at ||
      (start.at === event.at && start.installId === event.installId && start.seq <= event.seq)) + 1;
  }

  function writerTerm(event: LegendaryEvent) {
    return accepted(event) && !late.has(event.id) ? sequenceTerm(event) : 0;
  }

    return { raid, deadline, handoffRosterIds, snapshotId: chain.snapshotId, bench, events: normal, byID, disputed, report, verifiedReport,
      writerTerm, activeTerm, formerTerm, accepted, late, records };
  });
}
