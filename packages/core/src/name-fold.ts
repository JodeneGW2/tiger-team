export function foldName(text: string): string {
  return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/\s+/gu, " ").trim();
}

export function nameIncludes(text: string, wanted: string): boolean {
  return foldName(text).includes(foldName(wanted));
}

export function plainName(value: string): string {
  return value.normalize("NFKC").trim();
}

export function validName(value: string): boolean {
  return /^\p{L}{2,12}$/u.test(value);
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
