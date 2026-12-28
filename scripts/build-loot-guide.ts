import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface GuideTopic {
  readonly heading: string;
  readonly text: string;
}

export interface GuideSection {
  readonly id: string;
  readonly title: string;
  readonly tab: string;
  readonly summary: string;
  readonly topics: readonly GuideTopic[];
}

export interface ParsedGuide {
  readonly title: string;
  readonly sections: readonly GuideSection[];
}

const ROOT = new URL("../", import.meta.url);

export const GUIDE_SOURCE_PATH = fileURLToPath(new URL("addon/GUIDE.md", ROOT));

export const ADDON_GUIDE_LUA_PATH = fileURLToPath(new URL("addon/TigerQuartermaster/GuideData.lua", ROOT));

export const BOT_GUIDE_TS_PATH = fileURLToPath(new URL("apps/bot/src/loot-guide-data.ts", ROOT));

export const DISCORD_PIN_MD_PATH = fileURLToPath(new URL("docs/discord-loot-guide-pin.md", ROOT));

export const REQUIRED_SECTION_IDS = ["raiders", "loot-masters", "officers", "updates", "privacy", "faq"] as const;

const FORBIDDEN_LUA_TOKENS = /\b(?:AcceptTrade|InitiateTrade|PickupContainerItem|ReloadUI|SendChatMessage|loadstring)\b|\b(?:io|os)\./u;

type TopicBlock = { readonly kind: "bullet" | "paragraph"; readonly text: string };

export function parseGuideMarkdown(markdown: string): ParsedGuide {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  let title = "";
  const sections: { id: string; title: string; tab: string; summary: string; topics: { heading: string; blocks: TopicBlock[] }[] }[] = [];
  let currentSection: (typeof sections)[number] | null = null;
  let currentTopic: { heading: string; blocks: TopicBlock[] } | null = null;
  let blockKind: "bullet" | "paragraph" | null = null;
  let buffer: string[] = [];

  const flushBlock = (): void => {
    const text = buffer.join(" ").trim();
    const kind = blockKind;
    buffer = [];
    blockKind = null;

    if (text === "" || kind === null) return;

    if (currentTopic === null) throw new Error(`Text appeared outside a topic heading in section "${currentSection?.title ?? "root"}": ${text.slice(0, 60)}`);
    currentTopic.blocks.push({ kind, text });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line === "") {
      flushBlock();
      continue;
    }

    if (line.startsWith("<!--")) {
      const meta = /^<!--\s*guide:\s*(.+?)\s*-->$/u.exec(line);

      if (meta !== null) {
        if (currentSection === null) throw new Error("Found guide metadata comment before a section heading.");
        const pairs = new Map<string, string>();

        for (const part of (meta[1] ?? "").split(";")) {
          const [key, ...rest] = part.split("=");

          if (key !== undefined && rest.length > 0) pairs.set(key.trim(), rest.join("=").trim());
        }

        currentSection.id = pairs.get("id") ?? "";
        currentSection.tab = pairs.get("tab") ?? "";
        currentSection.summary = pairs.get("summary") ?? "";
      }

      continue;
    }

    if (line.startsWith("# ")) {
      flushBlock();
      title = line.slice(2).trim();
      continue;
    }

    if (line.startsWith("## ")) {
      flushBlock();
      currentTopic = null;
      currentSection = { id: "", title: line.slice(3).trim(), tab: "", summary: "", topics: [] };
      sections.push(currentSection);
      continue;
    }

    if (line.startsWith("### ")) {
      flushBlock();

      if (currentSection === null) throw new Error(`Topic "${line}" appeared before any section heading.`);
      currentTopic = { heading: line.slice(4).trim(), blocks: [] };
      currentSection.topics.push(currentTopic);
      continue;
    }

    if (line.startsWith("- ")) {
      flushBlock();
      blockKind = "bullet";
      buffer.push(line.slice(2).trim());
      continue;
    }

    if (blockKind === null) blockKind = "paragraph";
    buffer.push(line);
  }

  flushBlock();

  if (title === "") throw new Error("addon/GUIDE.md must start with a # title.");

  const formatBlocks = (blocks: readonly TopicBlock[]): string => {
    const parts: string[] = [];

    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];

      if (block === undefined) continue;
      const rendered = block.kind === "bullet" ? `- ${block.text}` : block.text;
      const previous = blocks[index - 1];

      if (previous !== undefined) {
        parts.push(previous.kind === "bullet" && block.kind === "bullet" ? "\n" : "\n\n");
      }

      parts.push(rendered);
    }

    return parts.join("");
  };

  const result: GuideSection[] = sections.map(section => {
    if (section.id === "" || section.tab === "" || section.summary === "") {
      throw new Error(`Section "${section.title}" is missing <!-- guide: id=...; tab=...; summary=... --> metadata.`);
    }

    if (section.topics.length === 0) throw new Error(`Section "${section.id}" must contain at least one ### topic.`);

    return {
      id: section.id,
      title: section.title,
      tab: section.tab,
      summary: section.summary,
      topics: section.topics.map(topic => ({
        heading: topic.heading,
        text: formatBlocks(topic.blocks),
      })),
    };
  });

  const ids = result.map(section => section.id);

  for (const required of REQUIRED_SECTION_IDS) {
    if (!ids.includes(required)) throw new Error(`addon/GUIDE.md is missing required section "${required}".`);
  }

  return { title, sections: result };
}

const GUIDE_LINE_CHARS = 92;

export function wrapLines(text: string, maxChars: number): string[] {
  const out: string[] = [];

  for (const paragraph of text.split("\n\n")) {
    const words = paragraph.replaceAll("`", "").split(/\s+/u).filter(word => word !== "").flatMap(word => breakLongWord(word, maxChars));
    let line = "";

    for (const word of words) {
      if (line === "") {
        line = word;
      } else if (line.length + 1 + word.length <= maxChars) {
        line = `${line} ${word}`;
      } else {
        out.push(line);
        line = word;
      }
    }

    if (line !== "") out.push(line);
  }

  return out;
}

function breakLongWord(word: string, maxChars: number): string[] {
  if (word.length <= maxChars) return [word];
  const pieces: string[] = [];
  let piece = "";

  for (const segment of word.split(/(?<=\/)/u)) {
    if (piece !== "" && piece.length + segment.length > maxChars) {
      pieces.push(piece);
      piece = "";
    }

    piece += segment;
  }

  return piece === "" ? pieces : [...pieces, piece];
}

function luaQuote(text: string): string {
  const escaped = text
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n");

  return `"${escaped}"`;
}

export function renderAddonGuideLua(guide: ParsedGuide): string {
  const lines: string[] = [
    "-- Generated by scripts/build-loot-guide.ts from addon/GUIDE.md. Do not edit.",
    "-- Keep text only and zero forbidden WoW API tokens (checked by addon/test/package.test.sh).",
    "local _, ns = ...",
    "",
    "local GuideData = {}",
    "",
    "GuideData.SECTIONS = {",
  ];

  for (const section of guide.sections) {
    lines.push("    {");
    lines.push(`        id = ${luaQuote(section.id)},`);
    lines.push(`        title = ${luaQuote(section.title)},`);
    lines.push(`        tab = ${luaQuote(section.tab)},`);
    lines.push(`        summary = ${luaQuote(section.summary)},`);
    lines.push("        lines = {");

    for (let index = 0; index < section.topics.length; index += 1) {
      const topic = section.topics[index];

      if (topic === undefined) continue;

      if (index > 0) lines.push('            { kind = "gap", text = "" },');
      lines.push(`            { kind = "heading", text = ${luaQuote(topic.heading)} },`);

      for (const block of topic.text.split("\n")) {
        const trimmed = block.trim();

        if (trimmed === "") continue;

        if (trimmed.startsWith("- ")) {
          const wrapped = wrapLines(trimmed.slice(2).trim(), GUIDE_LINE_CHARS);

          for (let lineIndex = 0; lineIndex < wrapped.length; lineIndex += 1) {
            const kind = lineIndex === 0 ? "bullet" : "bullet_cont";
            lines.push(`            { kind = "${kind}", text = ${luaQuote(wrapped[lineIndex] ?? "")} },`);
          }
        } else {
          for (const wrapped of wrapLines(trimmed, GUIDE_LINE_CHARS)) {
            lines.push(`            { kind = "body", text = ${luaQuote(wrapped)} },`);
          }
        }
      }
    }

    lines.push("        },");
    lines.push("    },");
  }

  lines.push("}");
  lines.push("");
  lines.push("if type(ns) == \"table\" then ns.GuideData = GuideData end");
  lines.push("return GuideData");
  lines.push("");

  const rendered = lines.join("\n");

  if (FORBIDDEN_LUA_TOKENS.test(rendered)) {
    throw new Error("Generated GuideData.lua contains a forbidden WoW API token.");
  }

  return rendered;
}

export function renderBotGuideTs(guide: ParsedGuide): string {
  const sectionIds = guide.sections.map(section => JSON.stringify(section.id)).join(", ");
  const serialized = JSON.stringify(guide.sections, null, 2);

  return `export interface LootGuideTopic {
  readonly heading: string;
  readonly text: string;
}

export interface LootGuideSection {
  readonly id: LootGuideSectionId;
  readonly title: string;
  readonly tab: string;
  readonly summary: string;
  readonly topics: readonly LootGuideTopic[];
}

export const LOOT_GUIDE_TITLE = ${JSON.stringify(guide.title)};

export const LOOT_GUIDE_POLICY_URL = "https://tigerteam.gg/loot-system";

export const LOOT_GUIDE_ADDON_URL = "https://tigerteam.gg/addon";

export const LOOT_GUIDE_SECTION_IDS = [${sectionIds}] as const;

export type LootGuideSectionId = (typeof LOOT_GUIDE_SECTION_IDS)[number];

export const LOOT_GUIDE_SECTIONS: readonly LootGuideSection[] = ${serialized};

export function findLootGuideSection(id: string): LootGuideSection | undefined {
  return LOOT_GUIDE_SECTIONS.find(section => section.id === id);
}
`;
}

export function renderDiscordPinMarkdown(guide: ParsedGuide): string {
  const lines: string[] = [
    "<!-- Generated by scripts/build-loot-guide.ts from addon/GUIDE.md. Prepared for pinning in Discord. Do not edit by hand. -->",
    "",
    `**${guide.title}**`,
    "",
    "Use `/loot guide` in any channel (or in a DM with the bot) to read any section privately, or open `/qm guide` inside WoW.",
    "",
    "**Install & links**",
    "• Raiders: https://tigerteam.gg/addon (sign in with Discord, run the installer, click **Install on this PC**)",
    "• Officers: https://tigerteam.gg/officers/addon (uploader) and https://tigerteam.gg/officers/prized (new drops & Legendaries)",
    "• Full loot rules & prized list: https://tigerteam.gg/loot-system",
    "• Public loot log: https://tigerteam.gg/loot",
    "• Privacy policy: https://tigerteam.gg/privacy",
    "",
    "**Sections in `/loot guide` and `/qm guide`**",
  ];

  for (const section of guide.sections) {
    lines.push(`• **${section.title}** (\`/loot guide section:${section.id}\`): ${section.summary}`);
  }

  lines.push(
    "",
    "**Quick commands**",
    "• `/me character set` — set your main character, class, and spec (locks 30 minutes before raid start)",
    "• `/loot me` · `/loot item` · `/loot why` · `/loot prized` · `/loot incidents` · `/loot guide`",
    "• Ask **@Tiger Team** any loot, addon, update, or privacy question in chat.",
    "",
  );

  return lines.join("\n").replaceAll(" — ", ": ");
}

export interface BuiltGuide {
  readonly addonLua: string;
  readonly botTs: string;
  readonly discordPin: string;
}

export function buildAll(): BuiltGuide {
  const markdown = readFileSync(GUIDE_SOURCE_PATH, "utf8");

  if (markdown.includes("—")) {
    throw new Error("addon/GUIDE.md must not contain em dashes (ASD-STE100 / unslop rule).");
  }

  const guide = parseGuideMarkdown(markdown);
  const discordPin = renderDiscordPinMarkdown(guide);
  const pinBody = discordPin.replace(/^<!--[^\n]*-->\n+/u, "");

  if (pinBody.length > 2_000) {
    throw new Error(`Discord pin message is ${pinBody.length} chars; must stay within Discord's 2000-character limit.`);
  }

  return {
    addonLua: renderAddonGuideLua(guide),
    botTs: renderBotGuideTs(guide),
    discordPin,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes("--check");
  const { addonLua, botTs, discordPin } = buildAll();

  const targets: readonly (readonly [string, string])[] = [
    [ADDON_GUIDE_LUA_PATH, addonLua],
    [BOT_GUIDE_TS_PATH, botTs],
    [DISCORD_PIN_MD_PATH, discordPin],
  ];

  if (checkOnly) {
    const stale: string[] = [];

    for (const [path, expected] of targets) {
      let actual = "";

      try {
        actual = readFileSync(path, "utf8");
      } catch {
        stale.push(path);
        continue;
      }

      if (actual !== expected) stale.push(path);
    }

    if (stale.length > 0) {
      console.error(`Loot guide copies are out of sync with addon/GUIDE.md:\n${stale.map(p => `- ${p}`).join("\n")}\nRun: nix develop -c node scripts/build-loot-guide.ts`);
      process.exit(1);
    }

    console.log("PASS loot-guide sync: GuideData.lua, loot-guide-data.ts, and discord-loot-guide-pin.md match addon/GUIDE.md");
  } else {
    for (const [path, content] of targets) writeFileSync(path, content);
    console.log(`Generated ${targets.length} loot guide files from addon/GUIDE.md`);
  }
}
