import * as Effect from "effect/Effect";
import type { ApplicationAi } from "@tiger/core/application";
import { judgeRoute, signalsOf, type PreviousTurn } from "../src/agent-route.ts";
import { agentSkillCatalog } from "../src/agent-skills.ts";
import * as Match from "effect/Match";

interface SkillCase {
  readonly text: string;
  readonly officer: boolean;
  readonly expected: string | null;
  readonly previous?: PreviousTurn;
}

const roster = { route: "planning", skills: ["officer-raid-nights", "raid-and-roster"] } as const;

export const skillCases: readonly SkillCase[] = [
  { text: "Who kept JoW up on the seven Kathris pulls?", officer: false, expected: "raid-logs" },
  { text: "What killed us on Vashj?", officer: false, expected: "raid-logs" },
  { text: "Who died first on Gruul and how was healer mana on that pull?", officer: false, expected: "raid-logs" },
  { text: "Replace the Warcraft Logs link for Tuesday's raid.", officer: true, expected: "officer-raid-logs" },
  { text: "Who won the cloak last night?", officer: false, expected: "member-loot-gear" },
  { text: "How do I install the loot addon?", officer: false, expected: "loot-guide" },
  { text: "Draft a roster from the crew list.", officer: true, expected: "officer-raid-nights" },
  { text: "Put me down as away next weekend.", officer: true, expected: "member-time-off" },
  { text: "Thanks, that helped a lot!", officer: false, expected: null },
  { text: "What about the other one?", officer: true, expected: null },
  { text: "Who won the cloak and what killed us on Vashj?", officer: false, expected: null },
  { text: "Replace the missing healer and keep one in each group.", officer: true, previous: roster, expected: "officer-raid-nights" },
  { text: "Show both groups again.", officer: true, previous: roster, expected: "officer-raid-nights" },
  { text: "Thanks, that is perfect.", officer: true, previous: roster, expected: null },
  { text: "Who can craft a runecloth bag?", officer: true, previous: roster, expected: "guild-crafts" },
  { text: "And pull 3?", officer: false, previous: { route: "analysis", skills: ["raid-logs"] }, expected: "raid-logs" },
  { text: "What mats?", officer: false, previous: { route: "simple", skills: ["guild-crafts"] }, expected: "guild-crafts" },
  { text: "Show Judgement of Wisdom uptime for each attempt.", officer: false, previous: { route: "analysis", skills: ["raid-logs"] }, expected: "raid-logs" },
  { text: "Check this raid list for people with no attendance.", officer: true, expected: "officer-raid-nights" },
  { text: "Draft the raid plan.", officer: true, expected: "officer-raid-nights" },
  { text: "Who is healing the raid?", officer: false, expected: "raid-and-roster" },
  { text: "Who is healing the raid tonight?", officer: true, expected: "raid-and-roster" },
];

export async function checkSkillRouting(ai: ApplicationAi, gateway: string, mode: "baseline" | "normal" | "reverse" | "without-context") {
  const rows = [];

  for (const item of skillCases) {
    const visible = agentSkillCatalog(item.officer);

    const skills = Match.value(mode).pipe(
      Match.when("baseline", () => []),
      Match.when("reverse", () => [...visible].reverse()),
      Match.orElse(() => visible),
    );

    const signals = signalsOf(item.text, item.previous !== undefined, { links: [], files: [], images: [] });
    const start = Date.now();
    const previous = mode === "normal" || mode === "reverse" ? item.previous : undefined;
    const decision = await Effect.runPromise(judgeRoute(ai, gateway, { text: item.text, signals, skills, ...previous && { previous } }));

    rows.push({ ...decision, followup: !!item.previous, expected: item.expected, elapsedMs: Date.now() - start });
  }

  return rows;
}
