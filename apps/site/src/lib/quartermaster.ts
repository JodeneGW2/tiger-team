export interface Fraction {
  readonly num: number;
  readonly den: number;
}

export interface Claimant {
  readonly name: string;
  readonly credit: Fraction;
  readonly turn: number;
}

export type Reason = "credit" | "turn";

export interface Award {
  readonly winner: string;
  readonly reason: Reason;
  readonly leaders: readonly string[];
  readonly share: Fraction;
  readonly after: readonly Claimant[];
}

export interface Ledger {
  readonly id: string;
  readonly claimants: readonly Claimant[];
}

export interface LedgerAward {
  readonly ledger: string;
  readonly before: readonly Ledger[];
  readonly after: readonly Ledger[];
  readonly award: Award;
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? Math.abs(a) : greatestCommonDivisor(b, a % b);
}

export function fraction(num: number, den: number): Fraction {
  if (den === 0) throw new RangeError("A credit balance cannot have a zero denominator");

  const sign = den < 0 ? -1 : 1;
  const divisor = greatestCommonDivisor(num, den) || 1;

  return { num: (sign * num) / divisor, den: (sign * den) / divisor };
}

export function add(left: Fraction, right: Fraction): Fraction {
  return fraction(left.num * right.den + right.num * left.den, left.den * right.den);
}

export function compare(left: Fraction, right: Fraction): number {
  return left.num * right.den - right.num * left.den;
}

export function formatCredit(value: Fraction): string {
  if (value.num === 0) return "0";

  const sign = value.num < 0 ? "−" : "+";
  const size = Math.abs(value.num);

  return value.den === 1 ? `${sign}${size}` : `${sign}${size}/${value.den}`;
}

export function awardInLedger(ledgers: readonly Ledger[], ledgerId: string): LedgerAward {
  const index = ledgers.findIndex(ledger => ledger.id === ledgerId);
  const selected = ledgers[index];

  if (selected === undefined) throw new RangeError(`Unknown ledger: ${ledgerId}`);

  const award = decide(selected.claimants);

  const after = ledgers.map((ledger, ledgerIndex) => ledgerIndex === index
    ? { ...ledger, claimants: award.after }
    : ledger);

  return { ledger: ledgerId, before: ledgers, after, award };
}

export function decide(claimants: readonly Claimant[]): Award {
  if (claimants.length < 2) throw new RangeError("An item is contested only with two or more claimants");

  const share = fraction(1, claimants.length);
  const shared = claimants.map(claimant => ({ ...claimant, credit: add(claimant.credit, share) }));

  let best = shared[0];

  if (best === undefined) throw new RangeError("An item is contested only with two or more claimants");

  for (const claimant of shared) {
    const difference = compare(claimant.credit, best.credit);

    if (difference > 0 || (difference === 0 && claimant.turn < best.turn)) best = claimant;
  }

  const leaders = shared
    .filter(claimant => compare(claimant.credit, best.credit) === 0)
    .sort((left, right) => left.turn - right.turn);

  const lastTurn = Math.max(...shared.map(claimant => claimant.turn));

  const after = shared.map(claimant => {
    if (claimant.name === best.name) {
      return { ...claimant, credit: add(claimant.credit, fraction(-1, 1)), turn: lastTurn };
    }

    return claimant.turn > best.turn ? { ...claimant, turn: claimant.turn - 1 } : claimant;
  });

  return {
    winner: best.name,
    reason: leaders.length > 1 ? "turn" : "credit",
    leaders: leaders.map(claimant => claimant.name),
    share,
    after,
  };
}

