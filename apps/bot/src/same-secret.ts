export function sameSecret(given: string, wanted: string): boolean {
  const left = new TextEncoder().encode(given);
  const right = new TextEncoder().encode(wanted);

  if (left.length !== right.length) return false;
  let difference = 0;

  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);

  return difference === 0;
}
