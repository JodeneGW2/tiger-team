export interface SplitPolicy {
  readonly intro: string;
  readonly sections: readonly PolicySection[];
}

export interface PolicySection {
  readonly id: string;
  readonly headingHtml: string;
  readonly bodyHtml: string;
  readonly note: string;
}

export const policyNotes = [
  ["1. What this policy covers", "What credit means and which raids these rules cover."],
  ["2. Claims, groups, and qualification", "Who can ask for an item and when recruits qualify."],
  ["3. How credit and turns decide", "How credit is calculated and how ties are decided."],
  ["4. Boss batches, delivery, and corrections", "Multiple drops, failed trades, and mistakes."],
  ["5. Example: four drops, different claimants", "Four drops with different people competing."],
  ["6. New raids and loot seasons", "When credit starts over and what carries forward."],
  ["7. Example: moving to a new season", "An example using old-season and new-season loot."],
  ["8. Questions about wins and losses", "Multiple wins, repeat winners, and rare drops."],
  ["9. Questions about recruits", "When recruit claims take priority."],
  ["10. Questions about claims and passing", "Passing, gear needs, and credit for a loss."],
  ["11. Questions about drop order, attendance, and characters", "Drop order, bench time, and character changes."],
  ["12. Questions about decisions and mistakes", "Officer decisions, failed trades, and record errors."],
  ["13. Questions about old credit and old items", "What happens to old credit and unfinished gear needs."],
  ["14. Questions about season changes", "Trial progress, new raids, and passing before a reset."],
  ["15. Records and allocation rules", "The records and calculations the software must keep."],
  ["16. Addon, Discord, and cloud service", "How the addon and Discord tools work."],
  ["17. Legendary chains", "List order, opting in, and passing on an offer."],
  ["18. Administration", "Published rules, access, and corrections."],
] as const;

const NUMBERED_HEADING = /<h2\b[^>]*>\s*(\d+\.[\s\S]*?)<\/h2>/gi;

export function splitPolicy(html: string, notes?: readonly (readonly [string, string])[]): SplitPolicy {
  const starts: { index: number; length: number; heading: string }[] = [];

  for (const match of html.matchAll(NUMBERED_HEADING)) {
    starts.push({ index: match.index, length: match[0].length, heading: match[1] ?? "" });
  }

  if (notes !== undefined && starts.length !== notes.length) throw new Error("Policy section count does not match its notes.");

  const sections = starts.map((start, order) => {
    const note = notes?.[order];

    if (notes !== undefined && start.heading !== note?.[0]) throw new Error(`Policy heading does not match its note: ${start.heading}`);
    const next = starts[order + 1];
    const bodyStart = start.index + start.length;

    return {
      id: `policy-${order + 1}`,
      headingHtml: start.heading,
      bodyHtml: html.slice(bodyStart, next === undefined ? html.length : next.index),
      note: note?.[1] ?? "",
    };
  });

  return { intro: starts[0] === undefined ? html : html.slice(0, starts[0].index), sections };
}
