import type { CopyKey } from "../src/legendary-walk.ts";

const offerCodePattern = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/u;

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function legendaryPassCode(text: string): string | null {
  const match = /^[ \t]*[Pp][Aa][Ss][Ss][ \t]*([A-Za-z0-9]{4})[ \t]*$/u.exec(text);
  const code = match?.[1]?.toUpperCase();

  return code !== undefined && offerCodePattern.test(code) ? code : null;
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
