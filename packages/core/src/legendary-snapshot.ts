interface MemberEvent {
  readonly id: number;
  readonly at: number;
  readonly by: string;
}

type MembershipEvent = MemberEvent & {
  readonly kind: "invite" | "opt_in" | "leave" | "holder";
};

type HolderVoid = MemberEvent & {
  readonly kind: "holder_void";
  readonly role: "gm" | "loot_officer";
  readonly voidsId: number;
  readonly reason: string;
  readonly confirmedTransfer?: boolean;
};

type HolderVoidConfirmation = MemberEvent & {
  readonly kind: "confirm_void";
  readonly voidsId: number;
};

export type LegendaryMembershipFact = MembershipEvent | HolderVoid | HolderVoidConfirmation;

export function legendaryStatusAtFreeze(memberId: string, freezeAt: number, facts: readonly LegendaryMembershipFact[]) {
  const beforeFreeze = facts.filter(fact => fact.at < freezeAt);
  const voided = new Set<number>();
  let interest: MembershipEvent | undefined;

  for (const fact of beforeFreeze) {
    if (fact.kind === "holder_void" && (fact.by !== memberId || fact.confirmedTransfer === true) && fact.reason.trim().length > 0 && beforeFreeze.some(confirmation =>
      confirmation.kind === "confirm_void" && confirmation.voidsId === fact.voidsId &&
      confirmation.by === memberId && confirmation.at <= fact.at)) {
      voided.add(fact.voidsId);
    }

    if ((fact.kind === "opt_in" || fact.kind === "leave") && fact.by === memberId &&
      (!interest || fact.at > interest.at || (fact.at === interest.at && fact.id > interest.id))) {
      interest = fact;
    }
  }

  if (beforeFreeze.some(fact => fact.kind === "holder" && !voided.has(fact.id))) return "holder";

  return interest?.kind === "opt_in" ? "interested" : null;
}

interface ChainVersion {
  readonly version: number;
  readonly active: boolean;
  readonly effectiveAt: number;
}

export function legendaryVersionAtFreeze<T extends ChainVersion>(versions: readonly T[], freezeAt: number): T | undefined {
  const latest = versions.toSorted((a, b) => b.version - a.version)
    .find(version => version.effectiveAt <= freezeAt);

  return latest?.active ? latest : undefined;
}
