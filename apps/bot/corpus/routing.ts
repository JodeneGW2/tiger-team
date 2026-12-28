import { signalsOf, type KINDS, type RouteCase } from "../src/agent-route.ts";
import { loadCorpus } from "./load.ts";

const groups: Readonly<Record<Exclude<keyof typeof KINDS, "none">, readonly string[]>> = {
  planning: ["h012", "h044", "h063", "h082", "h083", "h085", "h128"],
  reconciliation: ["h065", "h068", "h096"],
  analysis: ["h041", "h042", "h057", "h086"],
  tradeoff: ["h047", "h055", "h056", "h058"],
  debugging: ["h081"],
};

const hard = new Set(Object.values(groups).flat());

const pairs = [
  ["groups", "Who are the hunters in group A?", "Split the two hunters across A and B, keep each with their partner and maintain healer coverage."],
  ["screenshot", "Read the names in the pairing screenshot.", "Rebuild the draft from both screenshots. Flag conflicting pairs and make the fewest swaps."],
  ["followup", "Show both groups again", "Rebalance both groups"],
  ["schedule", "What time does the next raid start?", "Find two raid times across three time zones that always have two tanks and four healers."],
  ["roster", "List every raider and their class.", "Match alts to mains across the roster and signup sheet. Count each person once."],
  ["loot", "Who won the ring last night?", "The ledger and the trade receipt disagree about the ring. Reconstruct the award and identify the gap."],
  ["macro", "Where do I open the macro editor?", "My macro works on a target but fails on mouseover in combat. Trace the conditions and propose a fix."],
  ["addon", "How do I open the diagnostic panel?", "Why does the addon report a health error only during a pull even though the chat event is different?"],
  ["roles", "Who has the healer role?", "Should we recruit another healer or switch a damage dealer for progression? Compare availability and lost damage."],
  ["participation", "Who signed up for Tuesday?", "Who actually raided on Tuesday? Give the complete list."],
  ["history", "List the ranged DPS.", "Pick a ranged DPS with no raids on record and give their role."],
  ["availability", "Who is on reserve?", "Which reserves filled in last month and are signed up this week?"],
  ["attendance", "How many players attended last week?", "Compare six weeks of attendance across both teams. Account for cancellations and identify the weakest role."],
] as const;

const officerPairs = new Set(["groups", "screenshot", "followup", "schedule", "roster", "roles", "participation", "history", "availability", "attendance"]);

export function routingCases(): RouteCase[] {
  const cases: RouteCase[] = [];

  for (const item of loadCorpus()) {
    const turn = item.turns.at(-1);

    if (item.source !== "historical" || item.id === "h067" || !turn?.text.trim()) continue;

    const signals = signalsOf(turn.text, turn.replyTo !== undefined || turn.unrecordedReply, {
      links: turn.text.match(/https?:\/\/\S+/gu) ?? [], images: turn.attachments, files: [],
    });

    cases.push({ id: item.id, text: turn.text, signals, expect: hard.has(item.id) ? "opus" : "default" });
  }

  for (const [name, simple, complex] of pairs) {
    const officer = officerPairs.has(name);
    cases.push({ id: name + "-lookup", text: simple, expect: "default", officer }, { id: name + "-reasoning", text: complex, expect: "opus", officer });
  }

  return cases;
}
