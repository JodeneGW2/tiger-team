import { compareText } from "./name-fold.ts";
import type { CopyKey } from "./legendary-walk.ts";

interface EventTime {
  readonly installId: string;
  readonly seq: number;
  readonly at: number;
}

export interface ChainAward extends EventTime {
  readonly copy: CopyKey;
  readonly itemId: number;
  readonly slots: ReadonlySet<string>;
  readonly winner: string;
  readonly main: string;
}

interface Given extends EventTime {
  readonly kind: "given";
  readonly copy: CopyKey;
  readonly itemId: number;
  readonly slot: string;
  readonly to: string;
  readonly recipient: string | null;
  readonly writerMain: string;
  readonly formerWriterPhysical?: boolean;
  readonly linkedMasterLoot?: boolean;
  readonly authority: "writer" | "non_writer" | "unsupported" | "unsupported_master";
}

type DeliveryEvidence =
  | Given
  | { readonly kind: "failure"; readonly at: number; readonly proof: "left_group" | "offline_at_end" }
  | { readonly kind: "member_receipt" | "member_non_receipt"; readonly at: number; readonly memberId: string }
  | { readonly kind: "non_receipt"; readonly at: number; readonly memberId: string; readonly reason: string }
  | { readonly kind: "transfer_giver" | "transfer_recipient"; readonly at: number; readonly transferId: string; readonly memberId: string }
  | { readonly kind: "transfer_given"; readonly at: number; readonly transferId: string; readonly given: Given }
  | { readonly kind: "transfer_impossible"; readonly at: number; readonly transferId: string; readonly reason: string };

export type DeliveryFact = DeliveryEvidence & { readonly id: string };

export interface ChainTransfer {
  readonly id: string;
  readonly originalReceiptId: string;
  readonly giver: string;
  readonly recipient: string;
  readonly recipientMain: string;
  readonly at: number;
}

type DeliveryState =
  | { readonly kind: "unresolved" | "wrong_receipt" | "failed" | "non_receipt" }
  | { readonly kind: "delivered"; readonly receipt: string }
  | { readonly kind: "transferred"; readonly transfer: string };

type IncidentKind =
  | "non_writer_given" | "unsupported_given" | "wrong_receipt"
  | "contradicting_receipt" | "receipt_after_failure" | "receipt_after_non_receipt"
  | "transfer_conflict";

interface DeliveryIncident {
  readonly kind: IncidentKind;
  readonly fact: string;
}

function follows(given: EventTime, award: EventTime) {
  return given.at >= award.at && (given.installId !== award.installId || given.seq > award.seq);
}

function matches(given: Given, award: ChainAward) {
  return given.copy === award.copy && given.itemId === award.itemId && award.slots.has(given.slot);
}

export function establishesPhysicalLegendaryReceipt(receipt: Pick<Given, "authority" | "formerWriterPhysical" | "linkedMasterLoot">) {
  return receipt.authority === "writer" || receipt.authority === "unsupported_master" ||
    receipt.formerWriterPhysical === true || receipt.linkedMasterLoot === true;
}

export function isFinalLegendaryReceipt(given: Given, award: ChainAward) {
  return given.authority === "writer" && matches(given, award) && follows(given, award) &&
    given.recipient === award.winner && given.to === award.main;
}

export function unsupportedLegendaryReceipt(given: Given) {
  if (given.authority !== "unsupported" && given.authority !== "unsupported_master") return null;

  return {
    kind: "unsupported_given" as const,
    holder: establishesPhysicalLegendaryReceipt(given) ? given.recipient : null,
  };
}

interface DeliveryInput {
  readonly award: ChainAward;
  readonly facts: readonly DeliveryFact[];
  readonly transfers: readonly ChainTransfer[];
  readonly evidenceDeadline: number;
}

export function foldLegendaryDelivery(input: DeliveryInput) {
  const { award, transfers, evidenceDeadline } = input;
  const unique = new Map(input.facts.map(fact => [fact.id, fact]));

  const facts = [...unique.values()].sort((a, b) => {
    const left = a.kind === "given" ? a : null;
    const right = b.kind === "given" ? b : null;

    return a.at - b.at || compareText(left?.installId ?? "", right?.installId ?? "") ||
      (left?.seq ?? 0) - (right?.seq ?? 0) || compareText(a.id, b.id);
  });

  const holders = new Set<string>();
  const declarations = new Map<string, string>();
  const custody: string[] = [];
  const incidents: DeliveryIncident[] = [];
  const receipts = new Map<string, { readonly to: string; readonly member: string | null }>();
  const physical = new Set<string>();
  const direct: string[] = [];
  let wrong = false;
  const failure = facts.find(fact => fact.kind === "failure" && fact.at >= award.at);

  for (const fact of facts) {
    if (fact.kind === "member_receipt" && fact.memberId === award.winner && fact.at >= award.at) {
      direct.push(fact.id);
      declarations.set(fact.id, fact.memberId);
      receipts.set(fact.id, { to: award.main, member: fact.memberId });
    }

    if (fact.kind !== "given" || !matches(fact, award)) continue;

    if (fact.authority !== "writer") {
      const unsupported = unsupportedLegendaryReceipt(fact);
      incidents.push({ kind: unsupported?.kind ?? "non_writer_given", fact: fact.id });

      if (establishesPhysicalLegendaryReceipt(fact)) {
        wrong = true;
        receipts.set(fact.id, { to: fact.to, member: fact.recipient });
        physical.add(fact.id);

        if (fact.recipient !== null) holders.add(fact.recipient);
      }

      continue;
    }

    if (isFinalLegendaryReceipt(fact, award)) {
      direct.push(fact.id);
    } else if (follows(fact, award) && fact.to === fact.writerMain && fact.recipient !== award.winner &&
      physical.size === 0 && (!failure || fact.at < failure.at)) {
      custody.push(fact.id);
      continue;
    } else {
      wrong = true;
      incidents.push({ kind: "wrong_receipt", fact: fact.id });
    }

    receipts.set(fact.id, { to: fact.to, member: fact.recipient });
    physical.add(fact.id);

    if (fact.recipient !== null) holders.add(fact.recipient);
  }

  const nonReceipt = facts.find(fact => fact.kind === "non_receipt" && fact.memberId === award.winner &&
    fact.at > evidenceDeadline && fact.reason.trim().length > 0 && facts.some(declaration =>
      declaration.kind === "member_non_receipt" && declaration.memberId === fact.memberId &&
      declaration.at >= award.at && declaration.at <= fact.at));

  const memberReceipts = [...declarations].flatMap(([id, memberId]) => {
    if ([...physical].some(key => receipts.get(key)?.to !== award.main)) {
      receipts.delete(id);
      incidents.push({ kind: "contradicting_receipt", fact: id });

      return [];
    }

    holders.add(memberId);

    return [id];
  });

  const firstReceipt = direct[0];

  const final = direct.find(id => physical.has(id));

  let state: DeliveryState = { kind: "unresolved" };

  if (final) state = { kind: "delivered", receipt: final };
  else if (wrong) state = { kind: "wrong_receipt" };
  else if (firstReceipt) state = { kind: "delivered", receipt: firstReceipt };
  else if (failure) state = { kind: "failed" };
  else if (nonReceipt) state = { kind: "non_receipt" };

  for (const id of receipts.keys()) {
    const receipt = unique.get(id);

    if (nonReceipt) incidents.push({ kind: "receipt_after_non_receipt", fact: id });

    if (failure && receipt && receipt.at >= failure.at) incidents.push({ kind: "receipt_after_failure", fact: id });
  }

  const confirmedTransfers = new Set<string>();
  let impossibleForWinner = false;

  for (const transfer of transfers.toSorted((a, b) => a.at - b.at || compareText(a.id, b.id))) {
    const original = unique.get(transfer.originalReceiptId);

    if (original === undefined || (original.kind !== "given" && original.kind !== "member_receipt") ||
      original.at > transfer.at || receipts.get(original.id)?.member !== transfer.giver || transfer.giver === transfer.recipient) continue;
    let giver = false;
    let recipient = false;
    let impossible = false;

    for (const fact of facts) {
      if (!("transferId" in fact) || fact.transferId !== transfer.id || (fact.kind !== "transfer_given" && fact.at < transfer.at)) continue;

      if (fact.kind === "transfer_impossible" && fact.reason.trim().length > 0) impossible = true;

      if (fact.kind === "transfer_giver" && fact.memberId === transfer.giver) giver = true;

      if (fact.kind === "transfer_recipient" && fact.memberId === transfer.recipient) recipient = true;

      if (fact.kind === "transfer_given" && fact.given.authority === "writer" &&
        matches(fact.given, award) && (original.kind === "given" ? follows(fact.given, original) : fact.given.at >= award.at) && fact.given.recipient === transfer.recipient &&
        fact.given.to === transfer.recipientMain) recipient = true;
    }

    if (impossible && transfer.recipient === award.winner) impossibleForWinner = true;

    if (!giver || !recipient) continue;

    if (impossible || (state.kind === "transferred" && state.transfer !== transfer.id)) {
      incidents.push({ kind: "transfer_conflict", fact: transfer.id });
      continue;
    }

    holders.delete(transfer.giver);
    holders.add(transfer.recipient);
    confirmedTransfers.add(transfer.id);
    state = { kind: "transferred", transfer: transfer.id };
  }

  const firstTo = receipts.values().next().value;

  for (const [id, to] of receipts) {
    if (to.to !== firstTo?.to) incidents.push({ kind: "contradicting_receipt", fact: id });
  }

  const unresolved = firstReceipt === undefined && failure === undefined && nonReceipt === undefined &&
    confirmedTransfers.size === 0 && !impossibleForWinner;

  return { state, unresolved, holders: [...holders].sort(), custody, incidents, memberReceipts, confirmedTransfers: [...confirmedTransfers] };
}

export function duplicateLegendaryHolders(copies: readonly {
  readonly copy: CopyKey;
  readonly chainId: number;
  readonly holders: readonly string[];
}[]) {
  const byChain = new Map<number, Map<string, Set<CopyKey>>>();

  for (const record of copies) {
    const members = byChain.get(record.chainId) ?? new Map<string, Set<CopyKey>>();

    for (const member of record.holders) {
      const keys = members.get(member) ?? new Set<CopyKey>();
      keys.add(record.copy);
      members.set(member, keys);
    }

    byChain.set(record.chainId, members);
  }

  return [...byChain].toSorted(([a], [b]) => a - b).flatMap(([chainId, members]) =>
    [...members].toSorted(([a], [b]) => compareText(a, b)).flatMap(([memberId, keys]) =>
      keys.size > 1 ? [{ chainId, memberId, copies: [...keys].sort() }] : []));
}
