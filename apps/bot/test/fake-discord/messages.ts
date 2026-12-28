export function fakeMessageId(sequence: number): string {
  return String(700_000_000_000_000_000n + BigInt(sequence));
}
