export function since(now: string, days: number): string {
  return new Date(Date.parse(now) - days * 86_400_000).toISOString();
}

export function containsText(query: string | undefined): string | null {
  if (!query) return null;

  return `%${query.toLowerCase().replace(/[\\%_]/gu, "\\$&")}%`;
}
