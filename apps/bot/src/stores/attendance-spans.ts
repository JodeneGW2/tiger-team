export const ATTENDED_STATUSES = ["present", "late", "left_early"] as const;

export const ABSENT_STATUSES = ["no_show", "reserve_unused", "excused"] as const;

export type Span = readonly [from: number, to: number];

export function mergedSpans(spans: readonly Span[]): readonly Span[] {
  const merged: [number, number][] = [];

  for (const [from, to] of [...spans].sort((left, right) => left[0] - right[0])) {
    const last = merged.at(-1);

    if (to <= from) continue;

    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }

  return merged;
}

export function attendanceCoverage(input: readonly Span[]) {
  const spans = mergedSpans(input);

  return { spans, seconds: spans.reduce((total, [from, to]) => total + (to - from), 0) };
}
