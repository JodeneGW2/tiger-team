import * as Match from "effect/Match";

export type CopyKey = `${number}:${string}:${number}:${number}`;

export function copyKey(raidId: number, sourceGuid: string, itemId: number, number: number): CopyKey {
  return `${raidId}:${sourceGuid}:${itemId}:${number}`;
}

export interface LootCopy {
  readonly number: number;
  readonly key: CopyKey;
  readonly state: "open" | "decided" | "removed";
}

export function matchLootCopies(
  raidId: number, sourceGuid: string | null, itemId: number,
  slots: readonly number[], record: readonly LootCopy[],
) {
  if (!sourceGuid?.trim() || sourceGuid.includes(":")) return { kind: "held", reason: "missing_source" } as const;
  const known = record.filter(copy => copy.key === copyKey(raidId, sourceGuid, itemId, copy.number));
  const remaining = known.filter(copy => copy.state !== "removed").toSorted((a, b) => a.number - b.number);

  if (new Set(slots).size !== slots.length || (known.length > 0 && slots.length !== remaining.length)) {
    return { kind: "held", reason: "copy_count" } as const;
  }

  const last = Math.max(0, ...known.map(copy => copy.number));

  const matches = slots.toSorted((a, b) => a - b).map((slot, index) => {
    const number = last + index - remaining.length + 1;

    return { slot, copy: remaining[index] ?? { number, key: copyKey(raidId, sourceGuid, itemId, number), state: "open" as const } };
  });

  return { kind: "matched", matches } as const;
}

export interface ChainCandidate {
  readonly memberId: string;
  readonly main: string;
  readonly position: number;
  readonly tier: "qualified" | "recruit";
  readonly interested: boolean;
  readonly eligible: boolean;
  readonly holder: boolean;
  readonly unresolved: boolean;
}

export interface LootOpen {
  readonly roster: ReadonlyMap<string, "online" | "offline">;
  readonly lootable: ReadonlySet<string>;
  readonly possession: ReadonlySet<string>;
}

interface Exclusions {
  readonly holders: ReadonlySet<string>;
  readonly otherWinners: ReadonlySet<string>;
  readonly passes: ReadonlySet<string>;
  readonly failures: ReadonlySet<string>;
  readonly possession: ReadonlySet<string>;
}

export function legendaryExclusion(member: ChainCandidate | undefined, facts: Exclusions) {
  if (!member?.eligible) return "ineligible";

  if (member.holder || facts.holders.has(member.memberId)) return "holder";

  if (member.unresolved) return "unresolved";

  if (facts.otherWinners.has(member.memberId)) return "other_winner";

  if (facts.passes.has(member.memberId)) return "passed";

  if (facts.failures.has(member.memberId)) return "failed";

  if (facts.possession.has(member.memberId)) return "possession";

  return null;
}

export function nextLegendaryCandidate(candidates: readonly ChainCandidate[], loot: LootOpen, facts: Omit<Exclusions, "possession">) {
  const exclusions = { ...facts, possession: loot.possession };

  return candidates.toSorted((a, b) => Number(a.tier === "recruit") - Number(b.tier === "recruit") || a.position - b.position)
    .find(member => {
      const online = loot.roster.get(member.main);

      return member.interested && online !== undefined &&
        (online === "offline" || loot.lootable.size === 0 || loot.lootable.has(member.main)) &&
        legendaryExclusion(member, exclusions) === null;
    });
}

const offerCodePattern = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/u;

export function unusedOfferCode(code: string, used: ReadonlySet<string>) {
  return offerCodePattern.test(code) && !used.has(code);
}

export function legendaryPassCode(text: string) {
  const match = /^[ \t]*[Pp][Aa][Ss][Ss][ \t]*([A-Za-z0-9]{4})[ \t]*$/u.exec(text);
  const code = match?.[1]?.toUpperCase();

  return code !== undefined && offerCodePattern.test(code) ? code : null;
}

interface Offer {
  readonly number: number;
  readonly code: string;
  readonly memberId: string;
  readonly main: string;
  readonly deadline: number;
}

type CopyPhase =
  | { readonly kind: "walking" | "exhausted" | "failed" | "held" | "unclaimed" }
  | { readonly kind: "open" | "inherited" | "kept"; readonly offer: Offer }
  | { readonly kind: "awarded"; readonly winner: string; readonly route: "chain" | "fallback"; readonly at: number };

interface WalkCopy {
  readonly key: CopyKey;
  readonly itemId: number;
  readonly loot: LootOpen;
  readonly attempt: number;
  readonly offers: readonly Offer[];
  readonly passes: ReadonlySet<string>;
  readonly failures: ReadonlySet<string>;
  readonly recoveryHolders?: ReadonlySet<string>;
  readonly phase: CopyPhase;
}

export interface WalkStatus {
  readonly active: CopyKey | null;
  readonly order: readonly CopyKey[];
  readonly copies: ReadonlyMap<CopyKey, WalkCopy>;
  readonly codes: ReadonlySet<string>;
  readonly holders: ReadonlyMap<number, ReadonlySet<string>>;
  readonly held: ReadonlySet<CopyKey>;
}

export type WalkFact =
  | { readonly kind: "handoff"; readonly status: WalkStatus | null; readonly heldCopy: CopyKey | null; readonly priorComplete?: boolean }
  | { readonly kind: "loot"; readonly copies: readonly CopyKey[] }
  | { readonly kind: "holder"; readonly itemId: number; readonly memberId: string }
  | ({ readonly copy: CopyKey } & (
    | { readonly kind: "start"; readonly itemId: number; readonly loot: LootOpen; readonly attempt: number; readonly recoveryHolders?: ReadonlySet<string> }
    | { readonly kind: "offer" | "renew"; readonly offer: Offer; readonly recoverKnown?: boolean }
    | { readonly kind: "reply"; readonly number: number; readonly code: string; readonly sender: string; readonly memberId: string; readonly answer: "pass" | "keep"; readonly receivedAt: number }
    | { readonly kind: "timeout"; readonly number: number; readonly memberId: string }
    | { readonly kind: "award"; readonly memberId: string }
    | { readonly kind: "fail"; readonly memberId: string; readonly proof: FailureEvidence }
    | { readonly kind: "exhausted" }
    | { readonly kind: "removed" }
    | { readonly kind: "fallback"; readonly memberId: string | null }
  ));

export type FailureEvidence =
  | { readonly kind: "left_group"; readonly at: number; readonly membership: "absent" | "offline" | "online" }
  | { readonly kind: "offline_at_end"; readonly at: number; readonly plannedEnd: number; readonly membership: "absent" | "offline" | "online" };

export interface WalkEvent {
  readonly term: number;
  readonly seq: number;
  readonly at: number;
  readonly fact: WalkFact;
  readonly contentKey: string;
}

const nobody: ReadonlySet<string> = new Set();

function exclusions(status: WalkStatus, copy: WalkCopy): Exclusions {
  const holders = status.holders.get(copy.itemId) ?? nobody;

  return {
    holders: copy.recoveryHolders === undefined ? holders : new Set([...holders].filter(member => !copy.recoveryHolders?.has(member))),
    otherWinners: new Set([...status.copies.values()].flatMap(other =>
      other.key !== copy.key && other.itemId === copy.itemId && other.phase.kind === "awarded" ? [other.phase.winner] : [])),
    passes: copy.passes,
    failures: copy.failures,
    possession: copy.loot.possession,
  };
}

export function canGiveLegendary(status: WalkStatus, key: CopyKey, candidates: readonly ChainCandidate[]) {
  const copy = status.copies.get(key);

  if (copy?.phase.kind !== "awarded" || status.held.has(key)) return false;
  const winner = copy.phase.winner;

  return legendaryExclusion(candidates.find(member => member.memberId === winner), exclusions(status, copy)) === null;
}

export function legendaryCorrectionRecipient(
  candidates: readonly ChainCandidate[], events: readonly WalkEvent[],
  original: Pick<WalkEvent, "term" | "seq">, missed: ReadonlySet<string>,
) {
  const sameSequence = events.filter(event => event.term === original.term && event.seq === original.seq);
  const award = sameSequence[0];

  if (sameSequence.some(event => event.contentKey !== award?.contentKey || event.at !== award.at)) return undefined;

  if (award?.fact.kind !== "award") return undefined;

  const prefix = events.filter(event => event.term < original.term || (event.term === original.term && event.seq < original.seq));
  const { status } = replayLegendaryWalk(candidates, prefix);
  const copy = status.copies.get(award.fact.copy);

  if (!copy) return undefined;
  const facts = exclusions(status, copy);

  return nextLegendaryCandidate(candidates, copy.loot, { ...facts, passes: new Set([...facts.passes, ...missed]) });
}

interface WalkIncident {
  readonly kind: "invalid_transition" | "conflicting_event" | "missed_pass" | "missing_status" | "handoff_conflict";
  readonly term: number;
  readonly seq: number;
  readonly copy: CopyKey | null;
  readonly memberId: string | null;
}

function equalSet<T>(first: ReadonlySet<T>, second: ReadonlySet<T>) {
  return first.size === second.size && [...first].every(value => second.has(value));
}

function sameLoot(first: LootOpen, second: LootOpen) {
  return first.roster.size === second.roster.size && [...first.roster].every(([name, state]) => second.roster.get(name) === state)
    && equalSet(first.lootable, second.lootable) && equalSet(first.possession, second.possession);
}

function terminal(copy: WalkCopy | undefined) {
  return copy?.phase.kind === "awarded" || copy?.phase.kind === "failed" || copy?.phase.kind === "unclaimed";
}

function sameOffer(first: Offer, second: Offer) {
  return first.number === second.number && first.code === second.code && first.memberId === second.memberId &&
    first.main === second.main && first.deadline === second.deadline;
}

function advance(status: WalkStatus, candidates: readonly ChainCandidate[], event: WalkEvent): WalkStatus | null {
  const { fact, at } = event;

  if (fact.kind === "handoff") {
    if (!fact.status) {
      const copies = new Map(status.copies);
      const held = new Set(status.held);

      for (const key of [status.active, fact.heldCopy]) {
        if (key === null) continue;
        const copy = copies.get(key);

        if (terminal(copy)) continue;
        held.add(key);

        if (copy) copies.set(key, { ...copy, phase: { kind: "held" } });
      }

      return { ...status, copies, held, active: null };
    }

    const copies = new Map(fact.status.copies);
    const held = new Set([...status.held, ...fact.status.held]);
    const holders = new Map(status.holders);
    const priorComplete = fact.priorComplete ?? status.order.length > 0;

    if (priorComplete) {
      for (const key of copies.keys()) {
        if (status.copies.has(key)) continue;
        copies.delete(key);
        held.add(key);
      }
    } else {
      for (const [item, members] of fact.status.holders) {
        holders.set(item, new Set([...(holders.get(item) ?? nobody), ...members]));
      }
    }

    for (const [key, old] of status.copies) {
      const inherited = copies.get(key);

      if (inherited === undefined) {
        copies.set(key, old);

        if (!terminal(old)) held.add(key);
        continue;
      }

      const includes = (superset: WalkCopy, prefix: WalkCopy) => [...prefix.passes].every(member => superset.passes.has(member)) &&
        [...prefix.failures].every(member => superset.failures.has(member)) &&
        prefix.offers.every((offer, index) => {
          const entry = superset.offers[index];

          return entry !== undefined && sameOffer(entry, offer);
        });

      const inconsistent = priorComplete ? !includes(old, inherited) : !includes(inherited, old);

      const oldAwardFailed = old.phase.kind === "awarded" && inherited.failures.has(old.phase.winner) &&
        !status.holders.get(old.itemId)?.has(old.phase.winner);

      const advancedAttempt = !priorComplete && inherited.attempt > old.attempt &&
        (old.phase.kind === "failed" || oldAwardFailed || (!terminal(old) && inherited.failures.size > old.failures.size));

      const advancedFailure = !priorComplete && oldAwardFailed && inherited.phase.kind === "failed";

      const wrongAward = !advancedAttempt && inherited.phase.kind === "awarded" && old.phase.kind === "awarded" &&
        (inherited.phase.winner !== old.phase.winner || inherited.phase.route !== old.phase.route || inherited.phase.at !== old.phase.at);

      const phaseOffer = inherited.phase.kind === "open" || inherited.phase.kind === "kept" ? inherited.phase.offer : undefined;
      const lastOffer = inherited.offers.at(-1);
      const invalidOffer = phaseOffer !== undefined && (lastOffer === undefined || !sameOffer(phaseOffer, lastOffer));

      const staleOpen = inherited.phase.kind === "open" && (old.phase.kind === "inherited" ||
        (old.phase.kind === "walking" && old.passes.has(inherited.phase.offer.memberId)));

      const phaseConflict = inherited.phase.kind !== old.phase.kind && inherited.phase.kind !== "held" && !staleOpen;

      if (invalidOffer || inconsistent || wrongAward || (priorComplete && phaseConflict) ||
        (old.attempt !== inherited.attempt && !advancedAttempt) ||
        old.itemId !== inherited.itemId ||
        !sameLoot(old.loot, inherited.loot)) {
        copies.set(key, old);
        held.add(key);
      } else if (terminal(old) && !advancedAttempt && !advancedFailure) {
        copies.set(key, old);

        if (old.phase.kind !== inherited.phase.kind) held.add(key);
      } else {
        copies.set(key, { ...inherited, loot: old.loot, failures: priorComplete ? old.failures : inherited.failures });
      }
    }

    const key = fact.status.active;

    for (const [copyKey, copy] of copies) {
      if ((!terminal(copy) && copyKey !== key) || (terminal(copy) && copyKey === key)) held.add(copyKey);
    }

    const active = key === null || held.has(key) ? undefined : copies.get(key);

    if (active?.phase.kind === "open") {
      copies.set(active.key, { ...active, phase: { kind: "inherited", offer: active.phase.offer } });
    }

    const order = priorComplete ? status.order : [...new Set([...status.order, ...fact.status.order])];

    return { active: active?.key ?? null, order, copies, held, holders, codes: new Set([...status.codes, ...fact.status.codes]) };
  }

  if (fact.kind === "loot") {
    return { ...status, order: [...new Set([...status.order, ...fact.copies])] };
  }

  if (fact.kind === "holder") {
    const holders = new Map(status.holders);
    holders.set(fact.itemId, new Set([...(holders.get(fact.itemId) ?? nobody), fact.memberId]));

    return { ...status, holders };
  }

  if (fact.kind === "removed") {
    return { ...status, active: status.active === fact.copy ? null : status.active, held: new Set([...status.held, fact.copy]) };
  }

  if (status.held.has(fact.copy) && !(fact.kind === "start" && fact.recoveryHolders !== undefined)) return null;
  const current = status.copies.get(fact.copy);

  const setCopy = (copy: WalkCopy, active = status.active, codes = status.codes): WalkStatus =>
    ({ ...status, active, codes, copies: new Map(status.copies).set(copy.key, copy) });

  if (fact.kind === "start") {
    if (fact.recoveryHolders !== undefined) {
      if (status.active !== null || !status.order.includes(fact.copy) || fact.attempt !== 1) return null;

      const copy: WalkCopy = { key: fact.copy, itemId: fact.itemId, loot: fact.loot, attempt: fact.attempt,
        offers: [], passes: nobody, failures: nobody, recoveryHolders: fact.recoveryHolders, phase: { kind: "walking" } };

      const held = new Set(status.held);
      held.delete(fact.copy);

      return { ...setCopy(copy, fact.copy), held };
    }

    if (status.active !== null || (current ? current.phase.kind !== "failed" || fact.attempt !== current.attempt + 1 : fact.attempt !== 1)) return null;

    if (!current) {
      const first = status.order.find(key => !status.copies.has(key) && !status.held.has(key));

      if (first !== fact.copy) return null;
    }

    const pending = current ?? { key: fact.copy, itemId: fact.itemId, loot: fact.loot, offers: [], passes: nobody, failures: nobody };

    return setCopy({ ...pending, attempt: fact.attempt, phase: { kind: "walking" } }, fact.copy);
  }

  if (!current) return null;
  const { phase } = current;
  const facts = exclusions(status, current);

  if (fact.kind === "fail") {
    if (phase.kind !== "awarded" || fact.memberId !== phase.winner || facts.holders.has(fact.memberId)) return null;
    const proof = fact.proof;

    if (proof.at < phase.at || proof.at > at ||
      (proof.kind === "left_group" ? proof.membership !== "absent" : proof.membership !== "offline" || proof.at < proof.plannedEnd)) return null;

    return setCopy({ ...current, failures: new Set([...current.failures, fact.memberId]), phase: { kind: "failed" } });
  }

  if (fact.kind === "fallback") {
    if (phase.kind !== "exhausted" || status.active !== current.key) return null;

    if (fact.memberId === null) return setCopy({ ...current, phase: { kind: "unclaimed" } }, null);

    if (legendaryExclusion(candidates.find(member => member.memberId === fact.memberId), facts) !== null) return null;

    return setCopy({ ...current, phase: { kind: "awarded", winner: fact.memberId, route: "fallback", at } }, null);
  }

  if (status.active !== current.key) return null;

  return Match.value(fact).pipe(
    Match.when({ kind: "offer" }, currentFact => {
      if (phase.kind !== "walking") return null;
      const { offer } = currentFact;
      const known = currentFact.recoverKnown ? candidates.find(member => member.memberId === offer.memberId) : undefined;
      const next = known?.interested && legendaryExclusion(known, facts) === null ? known : nextLegendaryCandidate(candidates, current.loot, facts);

      if (!next || offer.memberId !== next.memberId || offer.main !== next.main || offer.number !== (current.offers.at(-1)?.number ?? 0) + 1 ||
        offer.deadline !== at + 60 || !unusedOfferCode(offer.code, status.codes)) return null;

      return setCopy({ ...current, offers: [...current.offers, offer], phase: { kind: "open", offer } }, current.key, new Set([...status.codes, offer.code]));
    }),
    Match.when({ kind: "renew" }, currentFact => {
      if (phase.kind !== "inherited") return null;
      const { offer } = currentFact;
      const old = phase.offer;

      if (offer.code !== old.code || offer.main !== old.main || offer.memberId !== old.memberId ||
        offer.number !== old.number || offer.deadline !== at + 60) return null;

      return setCopy({ ...current, offers: [...current.offers, offer], phase: { kind: "open", offer } });
    }),
    Match.discriminatorsExhaustive("kind")({
      reply: currentFact => {
        if (phase.kind !== "open") return null;
        const { offer } = phase;

        if (currentFact.number !== offer.number || currentFact.code !== offer.code || currentFact.sender !== offer.main ||
          currentFact.memberId !== offer.memberId || currentFact.receivedAt > at || currentFact.receivedAt < offer.deadline - 60 || currentFact.receivedAt >= offer.deadline) return null;

        if (currentFact.answer === "keep") return setCopy({ ...current, phase: { kind: "kept", offer } });

        return setCopy({ ...current, passes: new Set([...current.passes, currentFact.memberId]), phase: { kind: "walking" } });
      },
      timeout: currentFact => {
        if (phase.kind !== "open" || phase.offer.number !== currentFact.number || phase.offer.memberId !== currentFact.memberId || at < phase.offer.deadline) return null;

        return setCopy({ ...current, phase: { kind: "kept", offer: phase.offer } });
      },
      award: currentFact => {
        if (phase.kind !== "kept" || currentFact.memberId !== phase.offer.memberId ||
          legendaryExclusion(candidates.find(member => member.memberId === currentFact.memberId), facts) !== null) return null;

        return setCopy({ ...current, phase: { kind: "awarded", winner: currentFact.memberId, route: "chain", at } }, null);
      },
      exhausted: () => {
        if (phase.kind !== "walking" || nextLegendaryCandidate(candidates, current.loot, facts)) return null;

        return setCopy({ ...current, phase: { kind: "exhausted" } });
      },
    }),
  );
}

export function replayLegendaryWalk(candidates: readonly ChainCandidate[], events: readonly WalkEvent[]) {
  let status: WalkStatus = { active: null, order: [], copies: new Map(), codes: new Set(), holders: new Map(), held: new Set() };
  const incidents: WalkIncident[] = [];
  let writerTerm = 1;

  const bySequence = new Map<string, WalkEvent[]>();

  for (const event of events.toSorted((a, b) => a.term - b.term || a.seq - b.seq)) {
    const key = `${event.term}:${event.seq}`;
    const entries = bySequence.get(key) ?? [];
    entries.push(event);
    bySequence.set(key, entries);
  }

  for (const entries of bySequence.values()) {
    const event = entries[0];

    if (!event) continue;
    const { fact, term, seq } = event;

    if (entries.some(entry => entry.contentKey !== event.contentKey || entry.at !== event.at)) {
      incidents.push({ kind: "conflicting_event", term, seq, copy: null, memberId: null });
      continue;
    }

    if (term !== writerTerm && fact.kind !== "handoff") {
      incidents.push({ kind: "missing_status", term, seq, copy: "copy" in fact ? fact.copy : null, memberId: null });
      continue;
    }

    if (fact.kind === "handoff") {
      writerTerm = term;

      if (fact.status) {
        const priorComplete = fact.priorComplete ?? status.order.length > 0;

        if (priorComplete && [...fact.status.holders].some(([item, members]) =>
          [...members].some(member => !status.holders.get(item)?.has(member)))) {
          incidents.push({ kind: "handoff_conflict", term, seq, copy: null, memberId: null });
        }

        for (const before of status.copies.values()) {
          const after = fact.status.copies.get(before.key);

          for (const memberId of before.passes) {
            if (!after?.passes.has(memberId)) incidents.push({ kind: "missed_pass", term, seq, copy: before.key, memberId });
          }
        }
      } else {
        for (const key of new Set([status.active, fact.heldCopy])) {
          if (key !== null && !terminal(status.copies.get(key))) incidents.push({ kind: "missing_status", term, seq, copy: key, memberId: null });
        }
      }
    }

    const next = advance(status, candidates, event);

    if (next) {
      if (fact.kind === "handoff" && fact.status) {
        for (const key of next.held) {
          if (!status.held.has(key) && !fact.status.held.has(key)) {
            incidents.push({ kind: "handoff_conflict", term, seq, copy: key, memberId: null });
          }
        }
      }

      status = next;
    } else incidents.push({ kind: "invalid_transition", term, seq, copy: "copy" in fact ? fact.copy : null, memberId: null });
  }

  return { status, incidents: incidents.filter(incident => {
    if (incident.kind !== "missed_pass" || incident.copy === null || incident.memberId === null) return true;
    const copy = status.copies.get(incident.copy);

    return copy?.phase.kind === "awarded" && !copy.passes.has(incident.memberId);
  }) };
}
