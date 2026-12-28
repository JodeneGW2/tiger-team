import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { establishesPhysicalLegendaryReceipt, foldLegendaryDelivery, isFinalLegendaryReceipt, type ChainAward, type ChainTransfer, type DeliveryFact } from "@tiger/core/legendary-delivery";
import { canGiveLegendary, legendaryCorrectionRecipient, legendaryExclusion, matchLootCopies, replayLegendaryWalk, type ChainCandidate, type CopyKey, type LootOpen, type WalkEvent, type WalkFact, type WalkStatus } from "@tiger/core/legendary-walk";
import { looseStruct, positiveInt } from "@tiger/core/schema";
import { foldName, RAID_BEFORE_SECONDS } from "../stores/addon-wire.ts";
import { readLegendaryEvidence, legendaryEventKey, legendaryEventMember, type LegendaryEvent, type LegendaryUploadBatch } from "./legendary-evidence.ts";
import { chainSnapshotSchema, type ChainSnapshot } from "./legendary-snapshot.ts";
import { copyKeySchema, legendaryTransferSchema } from "./legendary-wire.ts";
import type { D1Failed } from "../stores/d1.ts";
import type { LegendaryEvidenceStore } from "../stores/legendary-evidence-store.ts";
import {
  LegendaryReconciliationStore,
  type ChainWritePlan,
  type CopyHolderWrite,
  type CopyTransferWrite,
  type CopyWritePlan,
  type IncidentWritePlan,
  type LegendaryIngestPlan,
  type MemberNoticeWrite,
  type UnboundReceiptWrite,
} from "../stores/legendary-reconciliation-store.ts";

export type LegendaryReconciliationStores = LegendaryReconciliationStore | LegendaryEvidenceStore;

type Evidence = Effect.Success<ReturnType<typeof readLegendaryEvidence>>;

type Chain = ChainSnapshot["chains"][number];

type FoundCopy = { readonly slot: string; readonly slots: Set<string> };

const writerClockSkewSeconds = 300;

const holderIDs = (state: WalkStatus, itemId: number) => state.holders.get(itemId) ?? new Set<string>();

const decisionSchema = Schema.Struct({
  state: Schema.String,
  winner: Schema.NullOr(Schema.String),
  main: Schema.NullOr(Schema.String),
  unresolved: Schema.Boolean,
  itemId: positiveInt,
  route: Schema.NullOr(Schema.Literals(["chain", "fallback"])),
  allowed: Schema.Array(Schema.String),
  slots: Schema.Array(Schema.String),
  unreported: Schema.Array(Schema.Int),
  record: looseStruct({
    custody: Schema.Array(Schema.String),
    receipts: Schema.Array(looseStruct({ id: Schema.String, authority: Schema.String })),
  }),
  correction: Schema.NullOr(Schema.Struct({ memberId: Schema.String, main: Schema.String })),
});

const decodeChainSnapshot = Schema.decodeUnknownSync(chainSnapshotSchema);

const decodeCopyKey = Schema.decodeUnknownSync(copyKeySchema);

const decodeDecision = Schema.decodeUnknownSync(decisionSchema);

const decodeLegendaryTransfer = Schema.decodeUnknownSync(legendaryTransferSchema);

export function legendaryRaidSnapshot(raidId: number): Effect.Effect<ChainSnapshot | undefined, D1Failed, LegendaryReconciliationStore> {
  return Effect.gen(function* () {
    const store = yield* LegendaryReconciliationStore;
    const raw = yield* store.readRaidSnapshot(raidId);

    return raw === null ? undefined : decodeChainSnapshot(JSON.parse(raw));
  });
}

export interface FrozenPrecursorSeason {
  readonly season_id: number;
  readonly status: "open" | "closed";
}

function collectPrecursorNames(
  missing: ReadonlySet<number>, events: readonly Pick<LegendaryEvent, "content">[],
): ReadonlyMap<number, string> {
  const names = new Map<number, string>();

  for (const event of events) {
    const { content } = event;

    if (content === null) continue;

    if (content.kind === "loot_seen") {
      for (const item of content.items) if (missing.has(item.item_id) && !names.has(item.item_id)) names.set(item.item_id, foldName(item.name));
    } else if ((content.kind === "award" || content.kind === "claims" || content.kind === "given") &&
      content.item_id != null && missing.has(content.item_id) && !names.has(content.item_id)) {
      names.set(content.item_id, foldName(content.name));
    }
  }

  return names;
}

export function frozenPrecursorSeasons(
  snapshot: ChainSnapshot, events?: readonly Pick<LegendaryEvent, "content">[],
): ReadonlyMap<number, FrozenPrecursorSeason> {
  const frozen = snapshot.precursor_seasons;

  if (frozen === undefined || snapshot.chains.length === 0) return new Map();
  const ids = [...new Set(snapshot.chains.map(chain => chain.precursor_id))];
  const byId = new Map(frozen.by_id.map(row => [row.item_id, row]));
  const mapped = new Map<number, FrozenPrecursorSeason>();
  const missing = new Set<number>();

  for (const id of ids) {
    const row = byId.get(id);

    if (row === undefined) missing.add(id);
    else if (row.season_id !== null) mapped.set(id, { season_id: row.season_id, status: row.status });
  }

  if (missing.size === 0 || events === undefined || frozen.by_name.length === 0) return mapped;
  const named = new Map(frozen.by_name.map(row => [foldName(row.name), row]));

  for (const [id, name] of collectPrecursorNames(missing, events)) {
    const row = named.get(name);

    if (row !== undefined) mapped.set(id, { season_id: row.season_id, status: row.status });
  }

  return mapped;
}

export function closedSeasonPrecursors(
  raidId: number, snapshot: ChainSnapshot, events?: readonly Pick<LegendaryEvent, "content">[],
): Effect.Effect<ReadonlySet<number>, D1Failed, LegendaryReconciliationStore> {
  if (snapshot.chains.length === 0) return Effect.succeed(new Set());
  const frozen = snapshot.precursor_seasons;

  if (frozen !== undefined) {
    if (frozen.raid_season_id === null) return Effect.succeed(new Set());

    return Effect.succeed(new Set(
      [...frozenPrecursorSeasons(snapshot, events).entries()]
        .flatMap(([id, row]) => (row.season_id !== frozen.raid_season_id && row.status === "closed" ? [id] : [])),
    ));
  }

  return Effect.gen(function* () {
    const store = yield* LegendaryReconciliationStore;
    const ids = [...new Set(snapshot.chains.map(chain => chain.precursor_id))];
    const { activeSeason, byId } = yield* store.readClosedSeasonPrecursors(raidId, ids);

    if (activeSeason === null) return new Set<number>();
    const known = new Map(byId.map(row => [row.item_id, row]));
    const closed = new Set<number>();
    const missing = new Set<number>();

    for (const id of ids) {
      const row = known.get(id);

      if (row === undefined) missing.add(id);
      else if (row.season_id !== null && row.season_id !== activeSeason && row.status === "closed") closed.add(id);
    }

    if (missing.size === 0 || events === undefined) return closed;
    const names = collectPrecursorNames(missing, events);

    if (names.size === 0) return closed;

    const byName = yield* store.readNamedPrecursorSeasons();

    const named = new Map(byName.map(row => [foldName(row.name), row]));

    for (const [id, name] of names) {
      const row = named.get(name);

      if (row !== undefined && row.season_id !== activeSeason && row.status === "closed") closed.add(id);
    }

    return closed;
  });
}

type Handoff = Extract<NonNullable<LegendaryEvent["content"]>, { kind: "handoff" }>;

type Given = Extract<NonNullable<LegendaryEvent["content"]>, { kind: "given" }>;

type Receipt = DeliveryFact & { readonly kind: "given" };

type HandoffStatus = NonNullable<Handoff["chain_status"]>;

type SeenHandoff = { readonly term: number; readonly from: string; readonly loot: LootOpen; readonly row: HandoffStatus["copies"][number] };

function lookupOpen(content: Extract<NonNullable<LegendaryEvent["content"]>, { kind: "chain_start" }>,
  event: LegendaryEvent, evidence: Evidence, mains: ReadonlySet<string>, inherited: SeenHandoff | undefined): LootOpen | null {
  const roster = evidence.byID.get(content.roster_ref);
  const seen = evidence.byID.get(content.loot_seen_ref);
  const rosterContent = roster?.content;
  const loot = seen?.content;
  const item = loot?.kind === "loot_seen" ? loot.items.find(row => row.copy_key === content.copy_key) : undefined;

  const matchesPrior = (ref: string, carried: string | undefined) =>
    inherited !== undefined && ref.startsWith(`${inherited.from}:`) && (carried === undefined || carried === ref);

  if (roster === undefined ? !matchesPrior(content.roster_ref, inherited?.row.roster_ref) :
    !roster.eligible || rosterContent?.kind !== "roster" || roster.at > event.at) return null;

  if (seen === undefined ? !matchesPrior(content.loot_seen_ref, inherited?.row.loot_seen_ref) :
    !seen.eligible || item === undefined || seen.at > event.at || (seen.installId === event.installId && seen.seq >= event.seq)) return null;

  if (roster && seen && roster.at > seen.at) return null;

  if (inherited !== undefined) return inherited.loot;

  const lootable = new Set(item?.candidates?.map(foldName).filter(name => mains.has(name)));

  if (lootable.size === 0 && (item?.candidates?.length ?? 0) > 0) lootable.add("");

  if (roster?.content?.kind !== "roster") {
    return null;
  }

  return {
    roster: new Map(roster.content.members.filter(row => mains.has(foldName(row.name)))
      .map(row => [foldName(row.name), row.online === true ? "online" : "offline"])),
    lootable,
    possession: new Set(content.possession.filter(memberId => roster.content?.kind === "roster" && roster.content.members.some(row => legendaryEventMember(roster, row.name) === memberId))),
  };
}

function handoffLoot(status: HandoffStatus, copy: CopyKey): LootOpen {
  const open = status.loot_open.filter(value => value.copy_key === copy);
  const lootable = new Set(open.flatMap(value => value.lootable === true ? [foldName(value.main)] : []));

  if (lootable.size === 0 && open.some(value => value.lootable === false)) lootable.add("");

  return {
    roster: new Map(open.flatMap(value => value.group_state === "absent" ? [] : [[foldName(value.main), value.group_state]])),
    lootable,
    possession: new Set(open.flatMap(value => value.possession ? [value.member_id] : [])),
  };
}

function handoffStatus(status: HandoffStatus, chain: Chain, at: number): WalkStatus {
  const copies: Map<CopyKey, WalkStatus["copies"] extends ReadonlyMap<CopyKey, infer Copy> ? Copy : never> = new Map();
  const held = new Set<CopyKey>();

  for (const row of status.copies) {
    if (row.chain_id !== chain.id || row.state === "seen") continue;

    const offers = status.offers.filter(value => value.copy_key === row.copy_key && value.attempt === row.attempt)
      .map(offer => ({ number: offer.offer_no, code: offer.code, memberId: offer.member_id, main: foldName(offer.main), deadline: offer.deadline }));

    const offer = offers.at(-1);

    const base = {
      key: row.copy_key, itemId: chain.precursor_id, loot: handoffLoot(status, row.copy_key), attempt: row.attempt, offers,
      passes: new Set(status.passes.filter(value => value.copy_key === row.copy_key).map(value => value.member_id)),
      failures: new Set(status.failures.filter(value => value.copy_key === row.copy_key).map(value => value.member_id)),
    };

    if (row.state === "held") held.add(row.copy_key);

    if ((row.state === "awarded" || row.state === "delivered") && row.winner_member_id != null) {
      copies.set(row.copy_key, { ...base, phase: { kind: "awarded", winner: row.winner_member_id, at: row.awarded_at ?? at, route: row.route ?? "chain" } });
    } else if ((row.state === "open" || row.state === "kept") && offer) {
      copies.set(row.copy_key, { ...base, phase: { kind: row.state, offer } });
    } else if (row.state === "walking" || row.state === "exhausted" || row.state === "failed" || row.state === "held" || row.state === "unclaimed") {
      copies.set(row.copy_key, { ...base, phase: { kind: row.state } });
    }
  }

  return {
    active: status.active_copy != null && copies.has(status.active_copy) ? status.active_copy : null,
    order: status.copies.filter(row => row.chain_id === chain.id).map(row => row.copy_key),
    copies, held, codes: new Set(status.codes),
    holders: new Map([[chain.precursor_id, new Set(status.holders.filter(row => row.chain_id === chain.id).map(row => row.member_id))]]),
  };
}

function priorWriterComplete(content: Handoff, evidence: Evidence) {
  const numbers = new Set<number>();
  let final: number | undefined;

  for (const row of evidence.events) {
    if (row.installId !== content.from_install_id || row.rseq == null || !evidence.accepted(row)) continue;
    numbers.add(row.rseq);

    if (row.content?.kind === "raid_end" && row.content.final_rseq === row.rseq) final = row.rseq;
  }

  if (numbers.size === 0) return false;
  const claimed = content.last_rseq ?? 0;
  let prefix = 0;

  while (numbers.has(prefix + 1)) prefix += 1;

  return (final !== undefined && prefix >= final) || (claimed > 0 && claimed <= prefix);
}

function deliveryEvidence(event: LegendaryEvent, content: Given, evidence: Evidence, context: {
  readonly custodian: string | undefined;
  readonly award: ChainAward | undefined;
  readonly slotVerified: boolean;
}): Omit<Receipt, "copy" | "slot" | "itemId"> {
  const recipient = legendaryEventMember(event, content.to);
  const heldByWriter = content.how !== "trade" && recipient === event.memberId;

  const wasWriter = evidence.report.writerStarts.some(start => start.installId === event.installId &&
    (event.rseq == null ? start.at <= event.at : start.rseq <= event.rseq));

  const wasCustodian = context.custodian === event.installId;

  const custodyTrade = wasCustodian && content.how === "trade" &&
    (evidence.accepted(event) || (event.hasPackage && event.rseq == null && content.snapshot_id === evidence.snapshotId));

  const lateAwardReceipt = evidence.accepted(event) && evidence.late.has(event.id) &&
    ((context.award?.installId === event.installId && context.award.seq > 0) || wasCustodian);

  const inTerm = evidence.writerTerm(event) > 0;
  const trusted = (inTerm && context.slotVerified) || custodyTrade || lateAwardReceipt;
  const custodyPickup = heldByWriter && (wasCustodian || (context.award !== undefined && context.award.winner !== recipient));
  const masterLoot = content.how === "master_loot" && !custodyPickup;
  const linkedMasterLoot = masterLoot && event.linkedOfficer && recipient !== undefined;
  const formerWriterPhysical = masterLoot && !inTerm && wasWriter && evidence.accepted(event);

  const authorityOf = () => {
    if (trusted) return "writer";

    if (event.hasPackage) return "non_writer";

    return masterLoot && event.linkedOfficer ? "unsupported_master" : "unsupported";
  };

  const authority = authorityOf();

  return {
    kind: "given", id: event.id, installId: event.installId, seq: event.seq, at: event.at,
    to: foldName(content.to), recipient: recipient ?? null,
    writerMain: heldByWriter ? foldName(content.to) : "", authority, formerWriterPhysical, linkedMasterLoot,
  };
}

function orderEvidenceEvents(evidence: Evidence) {
  const termFor = (event: LegendaryEvent) => event.content?.kind === "given" ? evidence.activeTerm(event) : evidence.writerTerm(event);
  const clock = new Map<string, number>();

  return evidence.events.toSorted((a, b) => a.seq - b.seq).map(event => {
    const at = Math.max(event.at, clock.get(event.installId) ?? 0);
    clock.set(event.installId, at);

    return { event, at, term: termFor(event) || Number.MAX_SAFE_INTEGER };
  }).sort((a, b) => a.term - b.term || a.at - b.at ||
    (a.event.installId < b.event.installId ? -1 : a.event.installId > b.event.installId ? 1 : 0) || a.event.seq - b.event.seq);
}

function chainCopies(raidId: number, chain: Chain) {
  const found = new Map<CopyKey, FoundCopy>();

  const validCopy = (key: CopyKey) => {
    const [raid, , item] = key.split(":");

    return Number(raid) === raidId && Number(item) === chain.precursor_id;
  };

  const addCopy = (key: CopyKey, slot: string) => {
    const current = found.get(key);

    if (current) current.slots.add(slot);
    else found.set(key, { slot, slots: new Set([slot]) });
  };

  return { found, validCopy, addCopy };
}

function decideClosedChain(chain: Chain, evidence: Evidence, raidId: number, unreported: readonly number[]) {
  const events = orderEvidenceEvents(evidence);
  const { found, validCopy, addCopy } = chainCopies(raidId, chain);

  const hasConflict = (event: LegendaryEvent) =>
    evidence.report.conflicts.some(row => row.installId === event.installId && row.rseq === event.rseq);

  const firstStart = evidence.report.writerStarts[0];

  const firstStartEvent = firstStart === undefined ? undefined
    : evidence.events.find(row => row.installId === firstStart.installId && row.rseq === firstStart.rseq);

  const preHandoffInitialWriter = (event: LegendaryEvent) => evidence.accepted(event) && event.hasPackage &&
    firstStart?.installId === event.installId && event.rseq != null && event.rseq < firstStart.rseq &&
    firstStartEvent?.content?.kind === "handoff" && firstStartEvent.content.from_install_id == null;

  const seenSlots = new Set<string>();
  const receipts = new Map<CopyKey, Receipt[]>();
  const confirmed = new Map<CopyKey, { readonly member: string; readonly id: string; readonly by: string }[]>();
  const unboundReceipts: { readonly memberId: string; readonly id: string; readonly by: string; readonly reason: string }[] = [];
  const incidents: { kind: string; fact: string; copy: CopyKey | null }[] = [];
  const rejected = new Set<string>();

  for (const { event } of events) {
    const { content } = event;

    if (content === null || hasConflict(event)) continue;
    const term = evidence.writerTerm(event);

    if (content.kind === "loot_seen" && evidence.accepted(event) && event.hasPackage && (term > 0 || preHandoffInitialWriter(event))) {
      for (const item of content.items) {
        if (item.item_id !== chain.precursor_id) continue;
        seenSlots.add(item.slot_key);

        if (item.copy_key !== undefined && validCopy(item.copy_key)) addCopy(item.copy_key, item.slot_key);
      }
    } else if (content.kind === "handoff" && term > 0 && content.chain_status != null) {
      for (const row of content.chain_status.copies) {
        if (row.chain_id !== chain.id || !validCopy(row.copy_key)) continue;
        seenSlots.add(row.slot_key);
        addCopy(row.copy_key, row.slot_key);
        incidents.push({ kind: "closed_season_precursor", fact: event.id, copy: row.copy_key });
      }
    }
  }

  for (const { event } of events) {
    const { content } = event;

    if (content === null || (content.kind === "given" && content.how === "manual_unclaimed")) continue;

    if (content.kind === "given" && content.item_id === chain.precursor_id) {
      if (hasConflict(event)) continue;
      const slot = content.slot_key;

      const copy = content.copy_key !== undefined && validCopy(content.copy_key) ? content.copy_key
        : [...found.entries()].find(([, row]) => slot != null && row.slots.has(slot))?.[0];

      const slotVerified = (copy !== undefined && slot != null && found.get(copy)?.slots.has(slot) === true) ||
        (slot != null && seenSlots.has(slot));

      const delivery = deliveryEvidence(event, content, evidence, { custodian: undefined, award: undefined, slotVerified });
      const lateWriterDelivery = evidence.accepted(event) && evidence.late.has(event.id) && evidence.report.history.includes(event.installId);

      const authority = delivery.authority === "writer" || ((preHandoffInitialWriter(event) || lateWriterDelivery) && slotVerified)
        ? "writer" : delivery.authority;

      const physical = establishesPhysicalLegendaryReceipt({ ...delivery, authority });
      const unsupported = authority === "unsupported" || authority === "unsupported_master";

      if (!physical) {
        incidents.push({ kind: unsupported ? "unsupported_given" : "non_writer_given", fact: event.id, copy: copy ?? null });
        continue;
      }

      if (copy !== undefined && slot != null) {
        addCopy(copy, slot);
        receipts.set(copy, [...(receipts.get(copy) ?? []), { ...delivery, authority, copy, slot, itemId: chain.precursor_id }]);

        if (delivery.recipient !== null) {
          confirmed.set(copy, [...(confirmed.get(copy) ?? []), { member: delivery.recipient, id: event.id, by: event.memberId }]);
        }
      } else if (delivery.recipient !== null) {
        unboundReceipts.push({
          memberId: delivery.recipient, id: event.id, by: event.memberId,
          reason: unsupported ? "given by an unsupported addon" : "closed-season precursor receipt",
        });
      }

      if (unsupported) incidents.push({ kind: "unsupported_given", fact: event.id, copy: copy ?? null });
      else if (delivery.recipient === null || !slotVerified) incidents.push({ kind: "unbound_receipt", fact: event.id, copy: copy ?? null });
      continue;
    }

    const isWalk = content.kind === "chain_start" || content.kind === "chain_offer" || content.kind === "chain_reply" ||
      content.kind === "chain_timeout" || content.kind === "chain_exhausted" || content.kind === "chain_fail" ||
      (content.kind === "award" && content.chain === true);

    if (isWalk && evidence.writerTerm(event) > 0 && content.chain_id === chain.id) {
      const copy = content.copy_key !== undefined && validCopy(content.copy_key) ? content.copy_key : null;
      rejected.add(event.id);
      incidents.push({ kind: "closed_season_precursor", fact: event.id, copy });
    }
  }

  const records = [...found].map(([copy, item]) => {
    const received = receipts.get(copy) ?? [];

    const decision: typeof decisionSchema.Type = {
      state: "closed_season", winner: null, main: null, unresolved: false, route: null, allowed: [],
      itemId: chain.precursor_id, slots: [...item.slots].sort(), unreported: [...unreported],
      record: {
        audit: [], skipped: {},
        loot_open_at: evidence.events.find(event => event.content?.kind === "loot_seen" &&
          event.content.items.some(row => row.copy_key === copy))?.at ?? null,
        lootMaster: null, transfers: [], offers: [], passes: [], failures: [], custody: [],
        receipts: received.map(row => ({
          id: row.id, to: row.to, authority: row.authority, at: row.at,
          late: (evidence.byID.get(row.id)?.receivedAt ?? 0) > evidence.deadline ||
            evidence.report.lateDeliveries.some(event => event.seq === row.seq && event.installId === row.installId),
        })),
      },
      correction: null,
    };

    const corrected: ChainTransfer[] = [];

    return { copy, item, decision, holders: confirmed.get(copy) ?? [], corrected };
  });

  const notices: { readonly memberId: string; readonly kind: "pass" | "possession" | "unresolved"; readonly copy: CopyKey; readonly at: number }[] = [];

  return { records, incidents, rejected, unboundReceipts, notices };
}

function decideChain(chain: Chain, evidence: Evidence, raidId: number, unreported: readonly number[]) {
  const candidates = chain.candidates.map((row): ChainCandidate => ({
    memberId: row.member_id, main: foldName(row.main), position: row.position, tier: row.tier,
    interested: row.interested, eligible: row.eligible, holder: row.holder, unresolved: row.unresolved,
  }));

  const mains = new Set(candidates.map(candidate => candidate.main));
  const events = orderEvidenceEvents(evidence);
  const { found, validCopy, addCopy } = chainCopies(raidId, chain);

  const transferPlans = evidence.records.flatMap(row => row.kind === "corrective_transfer" && row.evidence !== null && row.copy_key !== null ?
    [{ ...decodeLegendaryTransfer(JSON.parse(row.evidence)), id: String(row.id), at: Date.parse(row.at) / 1000, copy: decodeCopyKey(row.copy_key) }] : []);

  const appliedTransfers = new Set(evidence.records.flatMap(row => row.kind === "transfer_applied" && row.voids_id !== null ? [String(row.voids_id)] : []));

  const correctionFor = (receipt: DeliveryFact & { readonly kind: "given" }) => {
    const source = evidence.byID.get(receipt.id)?.content;

    if (source?.kind !== "given" || source.how !== "trade" || receipt.authority !== "writer") return undefined;

    return transferPlans.find(transfer => transfer.copy === receipt.copy && transfer.recipient === receipt.recipient &&
      transfer.recipientMain === receipt.to && transfer.originalReceiptId !== receipt.id);
  };

  const removed = new Set<CopyKey>();
  const seenAtHandoff = new Map<CopyKey, SeenHandoff>();
  const custodians = new Map<CopyKey, string>();
  const custodyAwards = new Map<string, ChainAward>();
  const wrongWithoutAward = new Set<CopyKey>();
  const facts: WalkEvent[] = [];
  const receipts = new Map<CopyKey, (DeliveryFact & { readonly kind: "given" })[]>();
  const awards = new Map<CopyKey, ChainAward>();
  const failedAwards = new Map<CopyKey, { award: ChainAward; failure: DeliveryFact & { kind: "failure" } }[]>();
  const confirmed = new Map<CopyKey, { readonly member: string; readonly id: string; readonly by: string }[]>();
  const allowed = new Map<CopyKey, string[]>();
  const rejected = new Set<string>();
  const notices: { readonly memberId: string; readonly kind: "pass" | "possession" | "unresolved"; readonly copy: CopyKey; readonly at: number }[] = [];
  const unboundReceipts: { readonly memberId: string; readonly id: string; readonly by: string; readonly reason: string }[] = [];
  const wireEvents = new Map<string, string>();
  const incidents: { kind: string; fact: string; copy: CopyKey | null }[] = [];
  const replay = () => replayLegendaryWalk(candidates, facts);
  let status = replay().status;

  const recoveries = new Map<number, {
    readonly event: LegendaryEvent;
    readonly from: string;
    readonly priorComplete: boolean;
    readonly copyHint: CopyKey | null;
    copy: CopyKey | null;
    started: boolean;
    priorAward: ChainAward | undefined;
  }>();

  const receiptFacts = (received: readonly (DeliveryFact & { readonly kind: "given" })[], award: ChainAward) =>
    received.filter(row => (!custodyAwards.has(row.id) || custodyAwards.get(row.id) === award) && correctionFor(row) === undefined);

  const write = (event: LegendaryEvent, term: number, fact: WalkFact) => {
    const seq = facts.length + 1;
    wireEvents.set(`${term}:${seq}`, event.id);
    facts.push({ term, seq, at: event.at, contentKey: legendaryEventKey(event), fact });
    status = replay().status;
  };

  function applyHandoff(event: LegendaryEvent, term: number, content: Handoff) {
    const priorComplete = priorWriterComplete(content, evidence);
    const inherited = content.chain_status;
    const from = content.from_install_id;
    const rows = inherited?.copies.filter(row => row.chain_id === chain.id) ?? [];

    if (term > 1 && from != null && !inherited && (content.held_copy != null || (content.last_rseq ?? 0) > 0)) {
      const copyHint = content.held_copy != null && validCopy(content.held_copy) ? content.held_copy : null;
      const copy = copyHint ?? status.active;
      const priorAward = copy === null ? undefined : awards.get(copy);
      recoveries.set(term, { event, from, priorComplete, copyHint, copy, started: false, priorAward });
    }

    const incompatible = rows.filter(row => !validCopy(row.copy_key) || (priorComplete &&
      (!found.get(row.copy_key)?.slots.has(row.slot_key) || ((row.custody === true || row.state === "delivered") && !removed.has(row.copy_key)))));

    const fakeHolder = priorComplete && inherited?.holders.some(row => row.chain_id === chain.id && !holderIDs(status, chain.precursor_id).has(row.member_id));

    for (const row of incompatible) incidents.push({ kind: "handoff_conflict", fact: event.id, copy: row.copy_key });

    if (fakeHolder) incidents.push({ kind: "handoff_conflict", fact: event.id, copy: null });

    const usable = incompatible.length === 0 && !fakeHolder ? inherited : null;

    if (inherited && !usable) rejected.add(event.id);

    if (usable && from != null) {
      for (const row of rows) {
        if (!priorComplete && !found.has(row.copy_key)) {
          addCopy(row.copy_key, row.slot_key);

          if (row.custody === true || row.state === "delivered") removed.add(row.copy_key);
        }

        if (row.state === "seen" && usable.loot_open.some(open => open.copy_key === row.copy_key)) {
          seenAtHandoff.set(row.copy_key, { term, from, loot: handoffLoot(usable, row.copy_key), row });
        }
      }
    }

    if (term > 1) write(event, term, { kind: "handoff", status: usable ? handoffStatus(usable, chain, event.at) : null,
      heldCopy: content.held_copy ?? inherited?.active_copy ?? null, priorComplete });

    if (!priorComplete && usable) {
      for (const [key, award] of awards) {
        const copy = status.copies.get(key);

        if (copy?.failures.has(award.winner) && !status.held.has(key)) awards.delete(key);
      }
    }

    for (const copy of status.copies.values()) {
      if (copy.phase.kind !== "awarded" || awards.has(copy.key) || status.held.has(copy.key)) continue;
      const { winner } = copy.phase;
      const main = candidates.find(candidate => candidate.memberId === winner)?.main;
      const seen = found.get(copy.key);

      if (main && seen) awards.set(copy.key, { copy: copy.key, itemId: chain.precursor_id, slots: seen.slots,
        winner: copy.phase.winner, main, at: copy.phase.at, seq: 0, installId: from ?? event.installId });
    }
  }

  function applyLootWindow(event: LegendaryEvent, term: number, content: Extract<NonNullable<LegendaryEvent["content"]>, { kind: "loot_seen" }>) {
    const keys: CopyKey[] = [];
    const items = content.items.filter(item => item.item_id === chain.precursor_id);
    const sources = new Set(items.map(item => item.source_guid));
    const recovery = recoveries.get(term);

    if (recovery && recovery.copy === null) {
      const reopened = items.find(item => item.copy_key !== undefined && found.has(item.copy_key));
      recovery.copy = reopened?.copy_key ?? (!recovery.priorComplete ? items[0]?.copy_key ?? null : null);

      if (recovery.copy !== null) recovery.priorAward = awards.get(recovery.copy);
    }

    for (const source of sources) {
      const seen = items.filter(item => item.source_guid === source);

      const known = [...found.keys()].flatMap(key => {
        if (source === undefined || !key.startsWith(`${raidId}:${source}:${chain.precursor_id}:`)) return [];

        const number = Number(key.split(":").at(-1));

        const replayedCopy = recovery?.copy === key && seen.some(item => item.copy_key === key);

        return [{ key, number, state: removed.has(key) && !replayedCopy ? "removed" as const : awards.has(key) ? "decided" as const : "open" as const }];
      });

      const match = matchLootCopies(raidId, source ?? null, chain.precursor_id, seen.map((_item, index) => index + 1), known);
      const uniqueSlots = new Set(seen.map(item => item.slot_key));

      if (match.kind === "held" || uniqueSlots.size !== seen.length || match.matches.some((row, index) => row.copy.key !== seen[index]?.copy_key)) {
        incidents.push({ kind: "invalid_copy", fact: event.id, copy: null });
        rejected.add(event.id);
        continue;
      }

      for (const item of seen) {
        if (item.copy_key === undefined) continue;
        addCopy(item.copy_key, item.slot_key);
        keys.push(item.copy_key);
      }
    }

    if (keys.length > 0) write(event, term, { kind: "loot", copies: keys });
  }

  function applyReceipt(event: LegendaryEvent, term: number, content: Given) {
    if (evidence.report.conflicts.some(row => row.installId === event.installId && row.rseq === event.rseq)) return;

    const slot = content.slot_key;
    const copy = content.copy_key !== undefined && validCopy(content.copy_key) ? content.copy_key : [...found.entries()].find(([, row]) => slot != null && row.slots.has(slot))?.[0];

    const award = copy === undefined ? undefined : awards.get(copy);
    const failed = copy === undefined ? undefined : failedAwards.get(copy)?.at(-1);
    const slotVerified = copy !== undefined && slot != null && found.get(copy)?.slots.has(slot) === true;

    const delivery = deliveryEvidence(event, content, evidence, {
      custodian: copy === undefined ? undefined : custodians.get(copy), award: award ?? failed?.award, slotVerified,
    });

    const physical = establishesPhysicalLegendaryReceipt(delivery);
    const unsupported = delivery.authority === "unsupported" || delivery.authority === "unsupported_master";

    if (copy === undefined || slot == null || (event.hasPackage && !slotVerified)) {
      incidents.push({ kind: term > 0 || delivery.authority === "writer" ? "unbound_receipt" : unsupported ? "unsupported_given" : "non_writer_given",
        fact: event.id, copy: copy ?? null });

      if (physical && delivery.recipient !== null && (unsupported || delivery.writerMain === "")) {
        unboundReceipts.push({ memberId: delivery.recipient, id: event.id, by: event.memberId,
          reason: unsupported ? "given by an unsupported addon" : "receipt has no verified loot slot" });
      }

      return;
    }

    if (term === 0 && !physical && !found.has(copy)) {
      incidents.push({ kind: unsupported ? "unsupported_given" : "non_writer_given", fact: event.id, copy });

      return;
    }

    const receipt: Receipt = { ...delivery, copy, slot, itemId: chain.precursor_id };
    addCopy(copy, slot);
    const received = receipts.get(copy) ?? [];
    received.push(receipt);
    receipts.set(copy, received);
    const attempt = award ?? failed?.award;
    const correction = correctionFor(receipt);

    const fold = attempt === undefined || correction !== undefined ? null : foldLegendaryDelivery({
      award: attempt,
      facts: [...receiptFacts(received, attempt), ...(award === undefined && failed ? [failed.failure] : [])],
      transfers: [], evidenceDeadline: evidence.deadline,
    });

    const receiptTerm = evidence.activeTerm(event);

    if (physical && content.how !== "trade") removed.add(copy);

    if (attempt !== undefined && fold?.custody.includes(receipt.id)) {
      custodians.set(copy, event.installId);
      custodyAwards.set(receipt.id, attempt);
    }

    if (attempt === undefined) {
      incidents.push({ kind: unsupported ? "unsupported_given" : receipt.authority === "writer" ? "wrong_receipt" : "non_writer_given", fact: event.id, copy });

      if (physical) wrongWithoutAward.add(copy);
    }

    if (physical && award === undefined && receiptTerm > 0) write(event, receiptTerm, { kind: "removed", copy });

    if (receipt.recipient !== null && physical && correction === undefined && !fold?.custody.includes(receipt.id)) {
      confirmed.set(copy, [...(confirmed.get(copy) ?? []), { member: receipt.recipient, id: event.id, by: event.memberId }]);

      if (award !== undefined && failedAwards.get(copy)?.some(prior =>
        prior.award.winner === receipt.recipient && prior.failure.at <= receipt.at)) {
        incidents.push({ kind: "receipt_after_failure", fact: receipt.id, copy });
      }

      if (receiptTerm > 0) write(event, receiptTerm, { kind: "holder", itemId: chain.precursor_id, memberId: receipt.recipient });
    }
  }

  function applyWalkEvent(event: LegendaryEvent, term: number, content: NonNullable<LegendaryEvent["content"]>) {
    if (term === 0 || !("copy_key" in content) || content.copy_key === undefined || content.chain_id !== chain.id) return;
    const copy = content.copy_key;
    const seen = found.get(copy);

    if (!seen || content.slot_key == null || !seen.slots.has(content.slot_key)) {
      rejected.add(event.id);
      incidents.push({ kind: "invalid_chain_event", fact: event.id, copy });

      return;
    }

    const current = status.copies.get(copy);

    if (content.kind !== "chain_start" && current?.attempt !== content.attempt) {
      rejected.add(event.id);
      incidents.push({ kind: "invalid_chain_event", fact: event.id, copy });

      return;
    }

    const outcome = Match.value(content).pipe(
      Match.withReturnType<WalkFact | null | "skip">(),
      Match.discriminatorsExhaustive("kind")({
        chain_start: currentContent => {
          const inherited = seenAtHandoff.get(copy);
          const loot = lookupOpen(currentContent, event, evidence, mains, inherited?.term === term ? inherited : undefined);

          if (!loot) return null;

          const recovery = recoveries.get(term);
          const recover = recovery?.copy === copy && !recovery.started;
          const otherHolders = new Set([...confirmed].flatMap(([key, holders]) => key === copy ? [] : holders.map(holder => holder.member)));
          const recoveryHolders = recover ? new Set((confirmed.get(copy) ?? []).map(holder => holder.member).filter(member => !otherHolders.has(member))) : undefined;
          const start = { kind: "start" as const, copy, itemId: chain.precursor_id, loot, attempt: currentContent.attempt };

          for (const memberId of loot.possession) {
            if (candidates.some(member => member.memberId === memberId && member.holder) || holderIDs(status, chain.precursor_id).has(memberId)) continue;
            notices.push({ kind: "possession", memberId, copy, at: event.at });
            incidents.push({ kind: "possession_without_receipt", fact: `${event.id}:${memberId}`, copy });
          }

          return recoveryHolders === undefined ? start : { ...start, recoveryHolders };
        },
        chain_offer: currentContent => {
          const recovery = recoveries.get(term);
          const firstRecoveryOffer = recovery?.started === true && recovery.copy === copy && current?.offers.length === 0;
          const recoverKnown = firstRecoveryOffer && recovery.copyHint === copy;

          return { kind: currentContent.renewed === true && !firstRecoveryOffer ? "renew" : "offer", copy, recoverKnown,
            offer: { number: currentContent.offer_no, code: currentContent.code, memberId: currentContent.member_id, main: foldName(currentContent.main), deadline: currentContent.deadline } };
        },
        chain_reply: currentContent => ({ kind: "reply", copy, number: currentContent.offer_no, code: currentContent.code, memberId: currentContent.member_id, sender: foldName(currentContent.sender), answer: currentContent.answer, receivedAt: currentContent.received_at }),
        chain_exhausted: () => ({ kind: "exhausted", copy }),
        chain_timeout: currentContent => ({ kind: "timeout", copy, number: currentContent.offer_no, memberId: currentContent.member_id }),
        chain_fail: currentContent => {
          const roster = evidence.byID.get(currentContent.evidence.roster_ref);
          const main = candidates.find(candidate => candidate.memberId === currentContent.member_id)?.main;

          if (!(roster?.eligible && roster.content?.kind === "roster" && roster.at === currentContent.evidence.at && main)) return null;

          const member = roster.content.members.find(row => foldName(row.name) === main);

          return { kind: "fail", copy, memberId: currentContent.member_id, proof: {
            kind: currentContent.evidence.kind, at: roster.at, plannedEnd: evidence.raid.end,
            membership: member === undefined ? "absent" : member.online === true ? "online" : "offline",
          } };
        },
        claims: currentContent => {
          const exhausted = status.copies.get(copy);

          if (exhausted?.phase.kind !== "exhausted" && !(exhausted?.phase.kind === "awarded" && exhausted.phase.route === "fallback" && (currentContent.revision ?? 1) > 1)) return null;
          const winners = new Set([...status.copies.values()].flatMap(other => other.key !== copy && other.phase.kind === "awarded" ? [other.phase.winner] : []));

          const exclusions = { holders: holderIDs(status, chain.precursor_id), otherWinners: winners,
            passes: exhausted.passes, failures: exhausted.failures, possession: exhausted.loot.possession };

          allowed.set(copy, candidates.filter(candidate => legendaryExclusion(candidate, exclusions) === null).map(candidate => candidate.memberId));

          return "skip";
        },
        given: () => null,
        award: currentContent => {
          const winner = currentContent.winner == null ? null : legendaryEventMember(event, currentContent.winner);

          if (currentContent.item_id !== chain.precursor_id) return null;

          if (currentContent.chain !== true && (currentContent.revision ?? 1) > 1 &&
            ((current?.phase.kind === "awarded" && current.phase.route === "fallback" && current.phase.winner === winner) ||
              (current?.phase.kind === "unclaimed" && allowed.has(copy) && winner === null))) return "skip";

          if (currentContent.chain === true && winner !== undefined && winner !== null && winner === currentContent.winner_member_id &&
            candidates.some(candidate => candidate.memberId === winner && candidate.main === foldName(currentContent.winner ?? ""))) return { kind: "award", copy, memberId: winner };

          if (currentContent.chain !== true && allowed.has(copy) && winner !== undefined && (winner === null || allowed.get(copy)?.includes(winner))) {
            return { kind: "fallback", copy, memberId: winner };
          }

          return null;
        },
      }),
    );

    if (outcome === "skip") return;
    const fact: WalkFact | null = outcome;

    if (fact === null) {
      incidents.push({ kind: "invalid_chain_event", fact: event.id, copy });
      rejected.add(event.id);

      return;
    }

    write(event, term, fact);
    const resulting = status.copies.get(copy);
    const phase = resulting?.phase;

    if (fact.kind === "start" && fact.recoveryHolders !== undefined && phase?.kind === "walking") {
      const recovery = recoveries.get(term);

      if (recovery !== undefined) recovery.started = true;
      awards.delete(copy);
    }

    if (fact.kind === "reply" && fact.answer === "pass" && !current?.passes.has(fact.memberId) && resulting?.passes.has(fact.memberId)) {
      notices.push({ kind: "pass", memberId: fact.memberId, copy, at: fact.receivedAt });
    }

    if (content.kind === "award" && phase?.kind === "awarded" && phase.at === event.at &&
      canGiveLegendary(status, copy, candidates) && content.winner != null) {
      awards.set(copy, { copy, itemId: chain.precursor_id, slots: seen.slots, winner: phase.winner, main: foldName(content.winner),
        at: event.at, seq: event.seq, installId: event.installId });
    }

    if (fact.kind === "fail" && phase?.kind === "failed") {
      const award = awards.get(copy);

      if (award !== undefined) {
        const previous = failedAwards.get(copy) ?? [];
        previous.push({ award, failure: { kind: "failure", id: event.id, at: event.at, proof: fact.proof.kind } });
        failedAwards.set(copy, previous);
        awards.delete(copy);
      }
    }
  }

  for (const { event } of events) {
    const { content } = event;
    const term = evidence.writerTerm(event);

    if (content === null) continue;

    if (content.kind === "given" && content.how === "manual_unclaimed") continue;

    if (content.kind === "handoff" && term > 0) applyHandoff(event, term, content);
    else if (content.kind === "loot_seen" && term > 0) applyLootWindow(event, term, content);
    else if (content.kind === "given" && content.item_id === chain.precursor_id) applyReceipt(event, term, content);
    else applyWalkEvent(event, term, content);
  }

  const replayed = replay();

  for (const incident of replayed.incidents) {
    const ref = `${incident.term}:${incident.seq}`;
    const source = wireEvents.get(ref);

    if (incident.kind === "missing_status" && recoveries.get(incident.term)?.event.id === source) continue;

    if (source !== undefined && (incident.kind === "invalid_transition" || incident.kind === "handoff_conflict")) rejected.add(source);
    incidents.push({ kind: incident.kind, fact: source ?? ref, copy: incident.copy });
  }

  const agreedReceipts = new Map<CopyKey, string>();

  for (const recovery of recoveries.values()) {
    const { event, copy, from, priorComplete, started, priorAward } = recovery;

    if (copy === null) continue;
    const oldReceipt = receipts.get(copy)?.find(receipt => receipt.installId === from && receipt.authority === "writer");
    const winner = awards.get(copy)?.winner ?? null;

    if (!priorComplete || !started) incidents.push({ kind: "missing_status", fact: event.id, copy });
    else if ((oldReceipt?.recipient ?? priorAward?.winner) != null && (oldReceipt?.recipient ?? priorAward?.winner) !== winner) {
      incidents.push({ kind: "handoff_conflict", fact: oldReceipt?.id ?? event.id, copy });
    } else if (oldReceipt && priorAward && isFinalLegendaryReceipt(oldReceipt, priorAward)) {
      agreedReceipts.set(copy, oldReceipt.id);
    }
  }

  for (const transfer of transferPlans) {
    if (appliedTransfers.has(transfer.id) && validCopy(transfer.copy) && !found.has(transfer.copy)) addCopy(transfer.copy, transfer.copy);
  }

  function projectCopy(copy: CopyKey, item: FoundCopy) {
    const activeAward = awards.get(copy);
    const failed = failedAwards.get(copy)?.at(-1);
    const award = activeAward ?? failed?.award;
    const walk = status.copies.get(copy);
    const received = receipts.get(copy) ?? [];

    const memberFacts = evidence.records.flatMap((row): (DeliveryFact & { readonly by: string })[] => {
      if (row.copy_key !== copy || (row.kind !== "member_receipt" && row.kind !== "member_non_receipt" && row.kind !== "non_receipt")) return [];
      const base = { id: `member:${row.id}`, memberId: row.member_id, at: Date.parse(row.at) / 1000, by: row.by };

      if (row.kind === "non_receipt") return row.reason === null ? [] : [{ ...base, kind: row.kind, reason: row.reason }];

      return [{ ...base, kind: row.kind }];
    });

    const transfers: ChainTransfer[] = transferPlans.filter(row => row.copy === copy);

    const transferFacts = evidence.records.flatMap((row): DeliveryFact[] => {
      if (row.copy_key !== copy || row.voids_id === null) return [];
      const base = { id: `member:${row.id}`, at: Date.parse(row.at) / 1000, transferId: String(row.voids_id) };

      if (row.kind === "transfer_giver" || row.kind === "transfer_recipient") return [{ ...base, kind: row.kind, memberId: row.member_id }];

      if (row.kind === "transfer_impossible" && row.reason !== null) return [{ ...base, kind: row.kind, reason: row.reason }];

      return [];
    });

    const physicalTransfers = received.flatMap((row): DeliveryFact[] => {
      const transfer = correctionFor(row);

      return transfer === undefined ? [] : [{ id: `transfer:${row.id}`, kind: "transfer_given", given: row, transferId: transfer.id, at: row.at }];
    });

    const agreedReceipt = agreedReceipts.get(copy);

    const delivery = award === undefined ? null : foldLegendaryDelivery({
      award, facts: [...receiptFacts(received, award).filter(receipt => receipt.id !== agreedReceipt), ...memberFacts, ...transferFacts, ...physicalTransfers,
        ...(activeAward === undefined && failed ? [failed.failure] : [])], transfers, evidenceDeadline: evidence.deadline,
    });

    const corrected = transfers.filter(row => appliedTransfers.has(row.id) || delivery?.confirmedTransfers.includes(row.id));

    const agreedDelivery = agreedReceipt !== undefined && delivery?.state.kind === "unresolved";

    if (corrected.length === 0 && award !== undefined && !agreedDelivery && delivery?.unresolved && evidence.report.gaps.some(gap => gap.installId === award.installId)) {
      notices.push({ kind: "unresolved", memberId: award.winner, copy, at: evidence.deadline });
    }

    for (const issue of delivery?.incidents ?? []) incidents.push({ ...issue, copy });
    const correctionFact = facts.find(event => event.fact.kind === "award" && event.fact.copy === copy && event.at === award?.at);
    const missed = new Set(replayed.incidents.flatMap(issue => issue.kind === "missed_pass" && issue.copy === copy && issue.memberId !== null ? [issue.memberId] : []));
    const correct = correctionFact === undefined || missed.size === 0 ? undefined : legendaryCorrectionRecipient(candidates, facts, correctionFact, missed);
    const phase = walk?.phase;

    const audit = auditRows(chain, walk, evidence);
    const skipped: Record<string, number> = {};

    for (const row of audit) {
      if (row.reason !== "Selected" && row.reason !== "Not reached") skipped[row.reason] = (skipped[row.reason] ?? 0) + 1;
    }

    const decision: typeof decisionSchema.Type = {
      state: corrected.length > 0 ? "transferred" : (agreedDelivery ? "delivered" : delivery?.state.kind) ??
        (wrongWithoutAward.has(copy) ? "wrong_receipt" : status.held.has(copy) ? "held" : phase?.kind ?? "seen"),
      winner: award?.winner ?? null, main: award?.main ?? null,
      unresolved: corrected.length === 0 && !agreedDelivery && (delivery?.unresolved ?? false),
      route: phase?.kind === "awarded" ? phase.route : phase?.kind === "unclaimed" && allowed.has(copy) ? "fallback" : null,
      allowed: allowed.get(copy) ?? [], itemId: chain.precursor_id, slots: [...item.slots].sort(), unreported: [...unreported],
      record: { audit, skipped, loot_open_at: evidence.events.find(event => event.content?.kind === "loot_seen"
        && event.content.items.some(item => item.copy_key === copy))?.at ?? null, lootMaster: award === undefined ? null : evidence.byID.get(`${award.installId}:${award.seq}`)?.memberId ?? null, transfers: transfers.map(row => ({ id: row.id, main: row.recipientMain,
        state: corrected.some(transfer => transfer.id === row.id) ? "confirmed" :
          transferFacts.some(fact => fact.kind === "transfer_impossible" && fact.transferId === row.id) ? "transfer not possible" : "pending" })),
        offers: walk?.offers.map(offer => ({ ...offer })) ?? [], passes: [...(walk?.passes ?? [])],
        failures: [...(walk?.failures ?? [])], custody: received.filter(row => custodyAwards.has(row.id)).map(row => row.id),
        receipts: received.map(row => ({ id: row.id, to: row.to, authority: row.authority, at: row.at,
          late: (evidence.byID.get(row.id)?.receivedAt ?? 0) > evidence.deadline ||
            evidence.report.lateDeliveries.some(event => event.seq === row.seq && event.installId === row.installId) })) },
      correction: correct === undefined ? null : { memberId: correct.memberId, main: correct.main },
    };

    const declared = memberFacts.flatMap(row => row.kind === "member_receipt" && delivery?.memberReceipts.includes(row.id)
      ? [{ member: row.memberId, id: row.id, by: row.by }] : []);

    return { copy, item, decision, holders: [...(confirmed.get(copy) ?? []), ...declared], corrected };
  }

  const records = [...found].map(([copy, item]) => projectCopy(copy, item));

  return { records, incidents, rejected, unboundReceipts, notices };
}

function auditRows(chain: Chain, walk: WalkStatus["copies"] extends ReadonlyMap<CopyKey, infer Copy> ? Copy | undefined : never, evidence: Evidence) {
  if (walk === undefined) return [];

  return chain.candidates.toSorted((a, b) => Number(a.tier === "recruit") - Number(b.tier === "recruit") || a.position - b.position).map(member => {
    const main = foldName(member.main);
    const present = walk.loot.roster.get(main);
    let reason = "Not reached";

    if (!member.eligible) reason = member.eligibility_reason ?? "Ineligible";
    else if (member.holder || walk.loot.possession.has(member.member_id)) reason = "Has the Bough";
    else if (member.unresolved) reason = "Pending delivery";
    else if (!member.interested) reason = "Did not join";
    else if (walk.passes.has(member.member_id)) reason = "Passed this copy";
    else if (walk.failures.has(member.member_id)) reason = "Delivery failed";
    else if (walk.phase.kind === "awarded" && walk.phase.winner === member.member_id) reason = "Selected";
    else if (present === undefined) {
      const start = evidence.events.find(row => row.content?.kind === "chain_start" && row.content.copy_key === walk.key);
      const roster = start?.content?.kind === "chain_start" ? evidence.byID.get(start.content.roster_ref) : undefined;

      const alt = roster?.content?.kind === "roster" ? roster.content.members.find(row =>
        legendaryEventMember(roster, row.name) === member.member_id)?.name : undefined;

      const before = roster === undefined ? undefined : evidence.events.find(row => row.at < roster.at && row.content?.kind === "roster" &&
        row.content.members.some(entry => foldName(entry.name) === main));

      if (alt !== undefined) reason = `On alt ${alt}`;
      else if (evidence.bench.some(mark => mark.member_id === member.member_id && roster !== undefined &&
        roster.at >= evidence.raid.start + mark.from_minute * 60 && roster.at < evidence.raid.start + mark.to_minute * 60)) reason = "On the recorded bench";
      else if (before !== undefined) reason = "Left before loot";
      else reason = "No raid group record at loot open";
    }
    else if (present === "online" && walk.loot.lootable.size > 0 && !walk.loot.lootable.has(main)) reason = "Not lootable at loot open";

    const row = { member: member.main, position: member.position, tier: member.tier, reason };

    return member.last_change === undefined ? row : { ...row, last_change: member.last_change };
  });
}

export function legendaryIngestPlan(
  raidId: number, snapshot: ChainSnapshot, now: string,
  upload?: LegendaryUploadBatch,
): Effect.Effect<LegendaryIngestPlan, D1Failed, LegendaryReconciliationStores> {
  return Effect.gen(function* () {
    const evidence = yield* readLegendaryEvidence(raidId, snapshot, upload);
    const incidentKeys = new Set<string>();
    const noticeKeys = new Set<string>();
    const copyKeys: CopyKey[] = [];
    const holderKeys = new Set<string>();
    const transferIds: string[] = [];

    const issues: { readonly kind: string; readonly fact: string; readonly copy: CopyKey | null }[] = [];
    const addIssue = (issue: (typeof issues)[number]) => issues.push(issue);

    for (const conflict of evidence.report.conflicts) addIssue({ kind: "conflicting_rseq", fact: `${conflict.installId}:${conflict.rseq}`, copy: null });

    for (const event of evidence.report.afterEnd) addIssue({ kind: "event_after_raid_end", fact: `${event.installId}:${event.seq}`, copy: null });

    const precursorIds = new Set(snapshot.chains.map(chain => chain.precursor_id));

    for (const event of evidence.events) {
      if (event.rseq != null || !event.hasPackage || event.content?.snapshot_id !== evidence.snapshotId) continue;
      const content = event.content;

      if (content.kind === "given" && content.how === "manual_unclaimed") continue;

      const chainLoot = content.kind === "loot_seen" ? content.items.some(item => precursorIds.has(item.item_id)) :
        "copy_key" in content && content.copy_key !== undefined || content.kind === "handoff" || content.kind === "raid_end";

      const writer = evidence.report.writerStarts[evidence.activeTerm(event) - 1];
      const gatedWriter = writer?.installId === event.installId && writer.through !== 0;

      if (chainLoot || gatedWriter) addIssue({ kind: "missing_rseq", fact: event.id, copy: null });
    }

    const rejected = new Set<string>();
    const closed = yield* closedSeasonPrecursors(raidId, snapshot, evidence.events);
    const chainPlans: ChainWritePlan[] = [];

    for (const chain of snapshot.chains) {
      const { records, incidents, rejected: invalid, unboundReceipts, notices } = closed.has(chain.precursor_id)
        ? decideClosedChain(chain, evidence, raidId, snapshot.unreported_raids)
        : decideChain(chain, evidence, raidId, snapshot.unreported_raids);

      for (const issue of incidents) addIssue(issue);

      const noticeWrites: MemberNoticeWrite[] = [];

      for (const notice of notices) {
        const key = JSON.stringify([notice.copy, notice.memberId, notice.kind]);
        noticeKeys.add(key);
        noticeWrites.push({ key, memberId: notice.memberId, kind: notice.kind, at: notice.at });
      }

      for (const id of invalid) rejected.add(id);

      const unboundWrites: UnboundReceiptWrite[] = [];

      for (const holder of unboundReceipts) {
        const key = `receipt:${holder.id}`;
        holderKeys.add(key);
        unboundWrites.push({ chainId: chain.id, memberId: holder.memberId, id: holder.id, by: holder.by, key, reason: holder.reason });
      }

      const copyWrites: CopyWritePlan[] = [];

      for (const { copy, item, decision, holders, corrected } of records) {
        copyKeys.push(copy);
        const holderWrites: CopyHolderWrite[] = [];

        for (const holder of holders) {
          const key = JSON.stringify(["receipt", holder.id, copy]);
          holderKeys.add(key);
          holderWrites.push({ member: holder.member, id: holder.id, by: holder.by, key });
        }

        const transferWrites: CopyTransferWrite[] = [];

        for (const transfer of corrected) {
          const authorization = evidence.records.find(row => String(row.id) === transfer.id);

          if (!authorization) continue;
          transferIds.push(transfer.id);
          holderKeys.add(`transfer-holder:${transfer.id}`);
          const receiptAt = evidence.byID.get(transfer.originalReceiptId)?.at ?? transfer.at;
          const firstDeclaration = new Date(Math.max(evidence.raid.start - RAID_BEFORE_SECONDS, receiptAt - writerClockSkewSeconds) * 1_000).toISOString();

          transferWrites.push({
            id: transfer.id,
            recipient: transfer.recipient,
            authorizationId: authorization.id,
            authorizationBy: authorization.by,
            originalReceiptId: transfer.originalReceiptId,
            giver: transfer.giver,
            firstDeclaration,
          });
        }

        copyWrites.push({
          copy,
          chainId: chain.id,
          slot: item.slot,
          json: JSON.stringify(decision),
          holders: holderWrites,
          transfers: transferWrites,
        });
      }

      chainPlans.push({ notices: noticeWrites, unboundReceipts: unboundWrites, copies: copyWrites });
    }

    const report = evidence.verifiedReport(rejected);
    const incidentWrites: IncidentWritePlan[] = [];

    for (const issue of issues) {
      const key = JSON.stringify([raidId, issue.copy, issue.kind, issue.fact]);

      if (incidentKeys.has(key)) continue;
      incidentKeys.add(key);
      const event = evidence.byID.get(issue.fact);

      const missingPrefix = event !== undefined && evidence.report.gaps.some(gap => !gap.lost && gap.missing.some(([first]) =>
        gap.installId === event.installId ? first < (event.rseq ?? 0) :
          evidence.report.history.slice(0, evidence.activeTerm(event) - 1).includes(gap.installId)));

      const pending = report.kind === "incomplete" && Date.parse(now) / 1_000 < evidence.deadline && (
        (issue.kind === "non_writer_given" && (event === undefined || (evidence.formerTerm(event) === 0 && !evidence.late.has(event.id)))) ||
        issue.kind === "missing_status" ||
        (issue.kind === "handoff_conflict" && event?.content?.kind === "handoff" && !priorWriterComplete(event.content, evidence)) ||
        (missingPrefix && ["unbound_receipt", "wrong_receipt", "invalid_copy", "invalid_chain_event", "invalid_transition"].includes(issue.kind))
      );

      incidentWrites.push({ key, copy: issue.copy, kind: issue.kind, fact: issue.fact, pending });
    }

    return {
      raidId,
      revision: evidence.raid.revision,
      now,
      disputed: evidence.disputed,
      chains: chainPlans,
      incidents: incidentWrites,
      copyKeys,
      holderKeys: [...holderKeys],
      transferIds,
      incidentKeys: [...incidentKeys],
      noticeKeys: [...noticeKeys],
      report: {
        kind: report.kind,
        historyJson: JSON.stringify(report.history),
        gapsJson: JSON.stringify(report.gaps),
      },
    };
  });
}

export function legendaryCopyDecisions(raidId: number) {
  return Effect.gen(function* () {
    const store = yield* LegendaryReconciliationStore;
    const rows = yield* store.readCopyDecisions(raidId);

    return new Map(rows.map(row => [decodeCopyKey(row.copy_key), decodeDecision(JSON.parse(row.decision))]));
  });
}

export function replayLegendaryRaid(raidId: number, now: string): Effect.Effect<void, D1Failed, LegendaryReconciliationStores> {
  return Effect.gen(function* () {
    const store = yield* LegendaryReconciliationStore;
    const snapshot = yield* legendaryRaidSnapshot(raidId);

    if (snapshot === undefined || !(yield* store.hasBatch())) return;

    for (let attempt = 0; attempt < 3; attempt++) {
      const plan = yield* legendaryIngestPlan(raidId, snapshot, now);
      const commitExit = yield* Effect.exit(store.commitIngest(plan));

      if (Exit.isSuccess(commitExit)) return;
      const found = Cause.findErrorOption(commitExit.cause);
      const cause = Option.isSome(found) ? found.value.cause : Cause.squash(commitExit.cause);

      if (attempt === 2 || !(cause instanceof Error) || !cause.message.includes("chain_raid_changed")) {
        return yield* Effect.failCause(commitExit.cause);
      }
    }
  });
}
