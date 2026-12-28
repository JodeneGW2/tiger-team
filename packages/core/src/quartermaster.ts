import { Hex } from "effect/encoding";

export interface Credit {
  readonly num: bigint;
  readonly den: bigint;
}

export const ZERO: Credit = { num: 0n, den: 1n };

function gcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;

  while (b !== 0n) [a, b] = [b, a % b];

  return a === 0n ? 1n : a;
}

export function credit(num: bigint, den: bigint): Credit {
  if (den === 0n) throw new RangeError("A credit denominator cannot be zero");
  const sign = den < 0n ? -1n : 1n;
  const divisor = gcd(num, den);

  return { num: (sign * num) / divisor, den: (sign * den) / divisor };
}

export function addCredit(left: Credit, right: Credit): Credit {
  return credit(left.num * right.den + right.num * left.den, left.den * right.den);
}

export function compareCredit(left: Credit, right: Credit): number {
  const difference = left.num * right.den - right.num * left.den;

  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

export function creditText(value: Credit): string {
  if (value.num === 0n) return "0";
  const sign = value.num > 0n ? "+" : "-";
  const magnitude = value.num < 0n ? -value.num : value.num;

  return value.den === 1n ? `${sign}${magnitude}` : `${sign}${magnitude}/${value.den}`;
}

export type Ledger = "ordinary" | "prized" | "offspec";

export const LEDGERS: readonly Ledger[] = ["ordinary", "prized", "offspec"];

export type ClaimGroupName = "main" | "offspec" | "qualified main" | "recruit main" | "qualified offspec" | "recruit offspec";

export interface Claim {
  readonly memberId: string;
  readonly claim: "main" | "offspec" | "pass";
  readonly qualified: boolean;
}

export interface SelectedGroup {
  readonly name: ClaimGroupName;
  readonly ledger: Ledger;
  readonly memberIds: readonly string[];
}

export function selectGroup(prized: boolean, claims: readonly Claim[]): SelectedGroup | null {
  const main = claims.filter(claim => claim.claim === "main");
  const offspec = claims.filter(claim => claim.claim === "offspec");

  const groups: readonly (readonly [ClaimGroupName, Ledger, readonly Claim[]])[] = prized
    ? [
      ["qualified main", "prized", main.filter(claim => claim.qualified)],
      ["recruit main", "prized", main.filter(claim => !claim.qualified)],
      ["qualified offspec", "offspec", offspec.filter(claim => claim.qualified)],
      ["recruit offspec", "offspec", offspec.filter(claim => !claim.qualified)],
    ]
    : [
      ["main", "ordinary", main],
      ["offspec", "offspec", offspec],
    ];

  for (const [name, ledger, members] of groups) {
    if (members.length > 0) return { name, ledger, memberIds: members.map(claim => claim.memberId) };
  }

  return null;
}

export interface Standing {
  readonly memberId: string;
  readonly credit: Credit;
  readonly turn: number;
}

export interface Ranked {
  readonly winner: Standing;
  readonly order: readonly Standing[];
  readonly reasons: ReadonlyMap<string, string>;
  readonly changes: ReadonlyMap<string, Credit>;
  readonly contested: boolean;
}

export function rankGroup(group: readonly Standing[]): Ranked | null {
  const order = [...group].sort((left, right) => compareCredit(right.credit, left.credit) || left.turn - right.turn);
  const winner = order[0];

  if (winner === undefined) return null;

  const reasons = new Map<string, string>();
  const changes = new Map<string, Credit>();

  if (order.length === 1) {
    reasons.set(winner.memberId, "Wins: the only claim in its group, so the item is free. No credit or turn changes.");

    return { winner, order, reasons, changes, contested: false };
  }

  const share = credit(1n, BigInt(order.length));
  const runnerUp = order[1];
  const tie = runnerUp !== undefined && compareCredit(winner.credit, runnerUp.credit) === 0;

  reasons.set(winner.memberId, tie ? "Wins: equal credit, earlier turn." : "Wins: highest credit.");

  for (const standing of order.slice(1)) {
    reasons.set(standing.memberId, compareCredit(standing.credit, winner.credit) === 0 ? "Equal credit, later turn." : "Lower credit.");
  }

  for (const standing of order) changes.set(standing.memberId, standing === winner ? addCredit(share, credit(-1n, 1n)) : share);

  return { winner, order, reasons, changes, contested: true };
}

export function outsideReason(selected: ClaimGroupName, claim: Claim): string {
  if (claim.claim === "pass") return "Passed.";

  if (selected === "main" || selected === "offspec") return "Main-spec claims exist.";

  if (selected.endsWith("main") && claim.claim === "offspec") return "Main-spec claims exist.";

  return "Qualified claims exist.";
}

export async function drawOrder(seed: string, ledger: Ledger, memberIds: readonly string[]): Promise<readonly string[]> {
  const keyed = await Promise.all(memberIds.map(async memberId => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${seed}:${ledger}:${memberId}`)));

    return { memberId, key: Hex.encode(digest) };
  }));

  return keyed.sort((left, right) => left.key.localeCompare(right.key) || left.memberId.localeCompare(right.memberId)).map(entry => entry.memberId);
}

export const QUALIFYING_RAIDS = 6;

export const CREDITED_MINUTES = 60;
