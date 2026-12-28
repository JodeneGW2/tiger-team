import type { DiscordMessagePayload } from "@tiger/core/discord";
import { roleLabel, titleLabel } from "./labels.ts";
import { ACCENT } from "./welcome.ts";

export const GUIDE_TITLE = "Using the Tiger Team bot";

export const RETIRED_GUIDE_TITLES = ["For members: using the Tiger Team bot"] as const;

const SITE = "https://tigerteam.gg";

interface GuideSection {
  readonly name: string;
  readonly lines: readonly string[];
}

export const GUIDE_SECTIONS: readonly GuideSection[] = [
  {
    name: "Questions",
    lines: [
      "• **@Tiger Team** + your question",
      "• Works in any channel",
      "• It asks back → reply to it",
      "• WoW Forever guides + web answers with source links",
      "• Try: when is raid? · what are my signups? · who are our tanks?",
    ],
  },
  {
    name: "Commands",
    lines: [
      "1. Type **/** in any channel or in a DM",
      "2. Pick a command",
      "3. Only you see the reply",
      "",
      "• `/me character set`: name, class, spec (do first)",
      "• `/me settings timezone:` → raid times in your time",
      "• `/raid signup` · `/away` · `/raid schedule`",
      "• `/events browse`: the guild event calendar and signups",
      "• `/events create`: organize a dungeon or battleground run",
      "• `/loot me`: your loot credit and turn. You claim loot in the game, with the addon",
      "• `/raid` · `/me` · `/loot`: everything else is in those menus",
    ],
  },
  {
    name: "Automatic",
    lines: [
      "• Class + raid role on your name",
      "• Raid reminder: 30 min",
      "• Raid card: 15 min",
      "• Calendar link: `/me profile`",
      `• [Roster + open seats](${SITE}/team) update themselves`,
    ],
  },
];

export const PRIVATE_THREAD_TEXT = "I don't do private threads. Catch me in a public channel.";

export const CHANNEL_UNREADABLE_TEXT = "Couldn't check this channel just now. Try me again in a minute.";

export function guideMessage(): DiscordMessagePayload {
  return {
    embeds: [{
      title: GUIDE_TITLE,
      color: ACCENT,
      fields: GUIDE_SECTIONS.map(section => ({ name: section.name, value: section.lines.join("\n") })),
    }],
    allowed_mentions: { parse: [] },
  };
}

export interface NewMember {
  readonly character: string | undefined;
  readonly className: string | undefined;
  readonly role: string | undefined;
  readonly spec?: string | null;
}

export function onboardingSteps(member: NewMember): string {
  const name = (member.character ?? "").trim().replace(/\s+/gu, " ");
  const hasName = /^\S+ \S+$/u.test(name);
  const className = member.className === undefined ? undefined : titleLabel(member.className);
  const described = [member.spec ? titleLabel(member.spec) : undefined, className].filter(Boolean).join(" ");

  const main = hasName && member.spec
    ? [`• Main: **${name}** (${described}), already set`, `• Change class or spec: \`/me character set name:${name} class:${className ?? ""} spec:\``]
    : hasName && className !== undefined
    ? [`• Main: **${name}** (${[className, member.role === undefined ? undefined : roleLabel(member.role)].filter(Boolean).join(", ")})`, `• Add your spec: \`/me character set name:${name} class:${className} spec:\``]
    : ["• Add your main: `/me character set` (name, class, spec)"];

  return [
    "**Use the bot**",
    "1. Type **/** in any channel or in a DM",
    "2. Pick a command",
    "3. Only you see the reply",
    "",
    "**Set up (once)**",
    ...main,
    "• Add an alt: `/me character set` with the alt's name",
    "• Class + raid role show on your name automatically",
    "• Time zone: `/me settings timezone:`",
    "",
    "**Each raid week**",
    "• `/raid signup`: raids you can make",
    "• `/away`: when you can't",
    "• `/raid schedule`: what's coming",
    "",
    "**Questions**",
    "• **@Tiger Team** + your question, any channel",
    "• Full guide: pinned in #raid",
  ].join("\n");
}
