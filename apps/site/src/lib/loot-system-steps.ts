import { add, decide, formatCredit, type Claimant, type LedgerAward } from "./quartermaster.ts";

export interface Readout {
  readonly label: string;
  readonly result: string;
}

export interface Raider {
  readonly name: string;
  readonly claim: string;
  readonly credit: string;
  readonly turn: string;
  readonly out: number;
  readonly reason: string;
}

export interface ContestStep extends Readout {
  readonly people: readonly Claimant[];
  readonly won: boolean;
  readonly winner: string;
}

export function nameList(names: readonly string[]): string {
  const last = names[names.length - 1];

  if (last === undefined) return "";

  if (names.length === 1) return last;

  return `${names.slice(0, -1).join(", ")} and ${last}`;
}

function stillIn(people: readonly Raider[], check: number): number {
  let count = 0;

  for (const person of people) {
    if (person.out === 0 || person.out > check) count += 1;
  }

  return count;
}

function removals(people: readonly Raider[], check: number): string {
  const byReason = new Map<string, string[]>();

  for (const person of people) {
    if (person.out !== check) continue;

    byReason.set(person.reason, [...(byReason.get(person.reason) ?? []), person.name]);
  }

  return Array.from(byReason, ([reason, names]) => `${nameList(names)} ${names.length === 1 ? "is" : "are"} out: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`).join(" ");
}

function field(people: readonly Raider[], check: number): string {
  const left = stillIn(people, check);

  if (left === 1) {
    const last = people.find(person => person.out === 0 || person.out > check)?.name ?? "One raider";

    return `${last} is the only raider still in.`;
  }

  return `${left} of ${people.length} raiders are still in.`;
}

export function waterfallReadout(people: readonly Raider[], checkNames: readonly string[], frame: number): Readout {
  const checks = checkNames.length;
  const winner = people.find(person => person.out === 0)?.name ?? "nobody";

  if (frame <= 0) {
    return { label: "Before the checks", result: `No check has run. All ${people.length} raiders are still in.` };
  }

  const gone = removals(people, frame);
  const label = `Check ${frame} of ${checks}: ${checkNames[frame - 1] ?? ""}`;

  if (gone !== "") {
    return { label, result: `${gone} ${field(people, frame)}` };
  }

  if (frame < checks) {
    return { label, result: `No raider leaves this check. ${winner} receives the item.` };
  }

  return {
    label,
    result: `The record keeps the claims, the winner ${winner}, the reason, the delivery, and the changes to credit and turns.`,
  };
}

export function contestSteps(people: readonly Claimant[]): readonly ContestStep[] {
  const award = decide(people);
  const shared = people.map(claimant => ({ ...claimant, credit: add(claimant.credit, award.share) }));
  const count = people.length;
  const tied = award.reason === "turn";
  const share = count === 2 ? "half a credit" : `1/${count} of a credit`;
  const leaders = nameList(award.leaders);
  const winnerShared = shared.find(claimant => claimant.name === award.winner)?.credit ?? award.share;
  const winnerAfter = award.after.find(claimant => claimant.name === award.winner)?.credit ?? award.share;

  return [
    {
      label: `${count} eligible claims`,
      result: `${count} people in the same priority group claim this item. Each has a credit balance and a turn.`,
      people,
      won: false,
      winner: "",
    },
    {
      label: `Each gains 1/${count}`,
      result: `Each claimant gains ${share} for taking part.`,
      people: shared,
      won: false,
      winner: "",
    },
    {
      label: "Compare credit",
      result: tied
        ? `${leaders} hold the same credit, so credit cannot decide it.`
        : `${award.winner} holds the highest credit.`,
      people: shared,
      won: false,
      winner: "",
    },
    {
      label: tied ? "The earlier turn decides" : `${award.winner} leads on credit`,
      result: tied
        ? `${award.winner} holds the earlier turn, so ${award.winner} receives the item.`
        : `No tie to break. ${award.winner} receives the item.`,
      people: shared,
      won: true,
      winner: award.winner,
    },
    {
      label: `${award.winner} spends 1 and moves back`,
      result: `${award.winner} spends one credit, going from ${formatCredit(winnerShared)} to ${formatCredit(winnerAfter)}, and moves to the back of the turn order. One credit was shared out and one was spent, so the group total has not changed.`,
      people: award.after,
      won: true,
      winner: award.winner,
    },
  ];
}

const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six"] as const;

function countWord(count: number): string {
  return COUNT_WORDS[count] ?? String(count);
}

export interface SeriesStep extends ContestStep {
  readonly drop: number;
}

function winSummary(people: readonly Claimant[], wins: ReadonlyMap<string, number>): string {
  const counts = people.map(claimant => wins.get(claimant.name) ?? 0);

  if (counts.every(count => count === 1)) {
    return `${nameList(people.map(claimant => claimant.name))} each won one item`;
  }

  return nameList(people.map((claimant, index) => {
    const count = counts[index] ?? 0;

    return `${claimant.name} won ${count} ${count === 1 ? "item" : "items"}`;
  }));
}

export function dropSeries(people: readonly Claimant[], drops: number): readonly SeriesStep[] {
  const names = nameList(people.map(claimant => claimant.name));

  const frames: SeriesStep[] = [{
    label: "Before the first drop",
    result: `${names} all want the same kind of item. ${countWord(drops)} of them drop over the next few raids, one at a time.`,
    people,
    won: false,
    winner: "",
    drop: 0,
  }];

  const wins = new Map<string, number>();
  let state = people;

  for (let drop = 1; drop <= drops; drop += 1) {
    const steps = contestSteps(state);

    for (const step of steps.slice(1)) {
      frames.push({ ...step, label: `Drop ${drop} of ${drops}: ${step.label}`, drop });
    }

    const last = steps.at(-1);

    if (last === undefined) break;

    wins.set(last.winner, (wins.get(last.winner) ?? 0) + 1);
    state = last.people;
  }

  const even = state.every(claimant => claimant.credit.num === 0);

  frames.push({
    label: `After ${drops} drops`,
    result: `${winSummary(state, wins)}. ${even ? "Every balance is back to zero." : "The group total is the same as before the first drop."}`,
    people: state,
    won: false,
    winner: "",
    drop: drops + 1,
  });

  return frames;
}

export function ledgerStartReadout(count: number): Readout {
  return {
    label: "Before any award",
    result: `All ${count} categories start at zero. An award in one category does not change the others.`,
  };
}

export function ledgerAwardReadout(result: LedgerAward, title: string): Readout {
  const ledger = result.after.find(candidate => candidate.id === result.ledger);
  const winner = ledger?.claimants.find(candidate => candidate.name === result.award.winner);
  const share = formatCredit(result.award.share).replace(/^\+/u, "");

  const why = result.award.reason === "turn"
    ? `${nameList(result.award.leaders)} have equal credit, so ${result.award.winner} wins on the earlier turn`
    : `${result.award.winner} has the most credit, so ${result.award.winner} wins`;

  return {
    label: `One contested item in ${title}`,
    result: `${why}. Each of the ${result.award.after.length} members gains ${share} of a credit, and ${result.award.winner} spends one and moves to turn ${winner?.turn ?? "the back"}. The other two categories do not change.`,
  };
}

const SEASON_CLOSING: Readout = {
  label: "The season closes",
  result: "Each member ends the season with a credit balance and a turn. The balances add up to zero, like every closed ledger.",
};

const SEASON_SORTED: Readout = {
  label: "The new turn order",
  result: "Highest credit gets the earliest new turn. Alex won the most, so Alex starts last.",
};

const SEASON_OPEN: Readout = {
  label: "The new season opens",
  result: "Everyone starts the new season at zero credit. Only the new turn order carries the old results forward.",
};

export function seasonReadout(frame: number): Readout {
  if (frame >= 2) return SEASON_OPEN;

  if (frame === 1) return SEASON_SORTED;

  return SEASON_CLOSING;
}
