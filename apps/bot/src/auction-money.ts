export function formatCopper(copper: number): string {
  const total = Math.max(0, Math.round(copper));
  const gold = Math.floor(total / 10_000);
  const silver = Math.floor((total % 10_000) / 100);
  const rest = total % 100;

  if (gold > 0) return silver > 0 ? `${gold}g ${silver}s` : `${gold}g`;

  if (silver > 0) return rest > 0 ? `${silver}s ${rest}c` : `${silver}s`;

  return `${rest}c`;
}
