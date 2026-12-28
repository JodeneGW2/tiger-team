import type { Difference } from "./compare.ts";

type Evidence = Difference & { readonly scenario: string };

type Finding = {
  readonly id: string;
  readonly finding: string;
  readonly policy: string;
  readonly source: string;
  readonly match: (change: Evidence) => boolean;
};

export const knownDefects: readonly Finding[] = [];

export const reviewedRunHashes = new Map<number, string>([
  [60, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  [2000, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
]);
