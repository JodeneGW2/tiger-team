interface Member {
  readonly memberId: string;
  readonly main: string;
  readonly position: number;
  readonly tier: "qualified" | "recruit";
  readonly interested: boolean;
  readonly eligible: boolean;
  readonly holder: boolean;
  readonly unresolved: boolean;
}

export function expectedTwoBoughHandoff(accounts: readonly string[], nextTurn: number) {
  const standings = (["m2", "m3"] as const).map(member => {
    const turn = Number(accounts.find(row => row.startsWith(`prized ${member} `))?.split(" ")[3]);

    if (!Number.isInteger(turn)) throw new Error("The claimant needs a prized turn.");

    return { member, turn };
  }).toSorted((a, b) => a.turn - b.turn);

  const winner = standings[0]?.member;
  const loser = standings[1];

  if (winner === undefined || loser === undefined) throw new Error("The fallback needs two claimants.");

  return {
    winner, loser: loser.member, nextTurn,
    copies: [
      { state: "delivered", winner: "m1", route: "chain" },
      { state: "delivered", winner, route: "fallback" },
    ],
    holders: ["m1", winner],
    drops: [{ winner_id: winner, prized: 1 }],
    accounts: accounts.map(row => {
      if (row.startsWith(`prized ${winner} `)) return `prized ${winner} -1/2 ${nextTurn}`;

      if (row.startsWith(`prized ${loser.member} `)) return `prized ${loser.member} 1/2 ${loser.turn}`;

      return row;
    }),
  };
}

export function expectedSeededCopies(accounts: readonly string[], nextTurn: number, routes: readonly {
  readonly chainWinner: string;
  readonly route: "chain" | "fallback";
}[]) {
  const fallback = routes.some(copy => copy.route === "fallback") ? expectedTwoBoughHandoff(accounts, nextTurn) : undefined;

  const copies = routes.map(copy => ({
    state: "delivered", winner: copy.route === "fallback" ? fallback?.winner : copy.chainWinner, route: copy.route,
  }));

  return { copies, holders: copies.map(copy => copy.winner), drops: fallback?.drops ?? [], accounts: fallback?.accounts ?? accounts };
}

export function expectedStoredRaid(rosterInDrawOrder: readonly Pick<Member, "memberId" | "main">[], pass: boolean, final: number) {
  const uploaded = new Set<number>();
  const winner = rosterInDrawOrder[pass ? 1 : 0];

  if (winner === undefined) throw new Error("The generated raid needs one more candidate.");
  const main = winner.main.toLowerCase();
  const sequences = Array.from({ length: final }, (_row, index) => index + 1);

  return {
    upload(numbers: readonly number[]) {
      for (const number of numbers) uploaded.add(number);
    },
    report() {
      return sequences.every(number => uploaded.has(number)) ? "reconciled" : "incomplete";
    },
    copies() {
      if (!uploaded.has(2)) return [];

      const delivered = uploaded.has(final - 1);

      return [{ state: delivered ? "delivered" : "unresolved", winner: winner.memberId, main, route: "chain",
        receipts: delivered ? [main] : [], holders: delivered ? [winner.memberId] : [] }];
    },
  };
}

interface RaidState {
  readonly roster: ReadonlyMap<string, "online" | "offline">;
  readonly lootable: ReadonlySet<string>;
  readonly possession: ReadonlySet<string>;
  readonly passes: ReadonlySet<string>;
  readonly taken: ReadonlySet<string>;
}

export function expectedOffer(members: readonly Member[], raid: RaidState): Member | undefined {
  const ordered = members.toSorted((a, b) => a.position - b.position);

  for (const tier of ["qualified", "recruit"]) {
    for (const member of ordered) {
      if (member.tier !== tier || !member.interested || !member.eligible || member.holder || member.unresolved) continue;

      if (raid.passes.has(member.memberId) || raid.taken.has(member.memberId) || raid.possession.has(member.memberId)) continue;

      switch (raid.roster.get(member.main)) {
        case "offline": return member;
        case "online":
          if (raid.lootable.size === 0 || raid.lootable.has(member.main)) return member;
          break;
      }
    }
  }

  return undefined;
}

export function expectedFallback(members: readonly Member[], raid: RaidState): Member | undefined {
  return members.toSorted((a, b) => a.position - b.position).find(member => member.eligible &&
    !member.holder && !member.unresolved && !raid.passes.has(member.memberId) &&
    !raid.taken.has(member.memberId) && !raid.possession.has(member.memberId) &&
    raid.roster.get(member.main) === "online");
}

interface Receipt {
  readonly writer: string;
  readonly number: number;
  readonly accepted: boolean;
  readonly contents: string;
}

export function expectedReport(
  facts: readonly Receipt[], declared: readonly { readonly writer: string; readonly final: number; readonly lost: boolean; readonly witnessed: boolean }[],
) {
  const active = declared.filter(row => row.witnessed || facts.some(fact => fact.writer === row.writer));

  if (active.length === 0) return "incomplete";
  let hasGap = false;

  for (const writer of active) {
    const own = facts.filter(fact => fact.writer === writer.writer);

    for (let sequence = 1; sequence <= writer.final; sequence += 1) {
      const atNumber = own.filter(fact => fact.number === sequence);

      if (new Set(atNumber.map(fact => fact.contents)).size > 1) return "incomplete";

      if (atNumber.some(fact => fact.accepted)) continue;

      if (!writer.lost) return "incomplete";
      hasGap = true;
    }
  }

  return hasGap ? "reported_with_gap" : "reconciled";
}

export function expectedPassAndReopen(first: string, second: string) {
  return {
    copies: [
      { state: "delivered", winner: second, passes: [first] },
      { state: "delivered", winner: first, passes: [] },
    ],
    holders: [second, first],
    incidents: [],
    report: "reconciled",
  };
}

export function expectedFormerWriterReceipt(recipient: string, winner: string) {
  return {
    holders: [recipient],
    copy: { winner, state: "wrong_receipt", authority: "non_writer" },
    incidents: ["non_writer_given"],
  };
}

export function expectedMissingHandoff(recipient: string) {
  return {
    state: "wrong_receipt",
    holders: [recipient],
    incidents: ["missing_status", "wrong_receipt"],
    report: "incomplete",
  };
}
