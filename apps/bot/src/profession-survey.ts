import * as Effect from "effect/Effect";
import type { D1Failed } from "./stores/d1.ts";
import { ProfessionForumStore } from "./stores/profession-forum-store.ts";
import { COVERAGE_MINIMUM, COVERAGE_TARGET, PRIMARY_PROFESSIONS, SECONDARY_PROFESSIONS, UNDECIDED, parsePlanChoices } from "./stores/profession-policy.ts";

interface SurveyCharacter {
  readonly name: string;
  readonly main: boolean;
  readonly status: "confirmed" | "tentative" | null;
  readonly flexible: boolean;
  readonly primary: string[];
  readonly secondary: string[];
}

export function professionSurveyLines(): Effect.Effect<readonly string[], D1Failed, ProfessionForumStore> {
  return Effect.gen(function*() {
    const store = yield* ProfessionForumStore;
    const rows = yield* store.listSurveyRows();
    const characters = new Map<number, SurveyCharacter>();
    const members = new Map<string, { readonly name: string; readonly raidRank: boolean; responded: boolean }>();
    const raidRanks = new Set(["gm", "officer", "raider", "founding", "trial", "reserve"]);

    for (const row of rows) {
      let member = members.get(row.member_id);

      if (member === undefined) {
        member = { name: safeName(row.display_name), raidRank: raidRanks.has(row.rank), responded: false };
        members.set(row.member_id, member);
      }

      if (row.is_main === 1 && row.status !== null) member.responded = true;

      if (row.character_id === null) continue;

      let character = characters.get(row.character_id);

      if (character === undefined) {
        character = { name: safeName(`${row.first_name ?? ""} ${row.last_name ?? ""}`), main: row.is_main === 1, status: row.status, flexible: row.flexible === 1, primary: [], secondary: [] };
        characters.set(row.character_id, character);
      }

      if (row.slot !== null && row.profession !== null) character[row.slot].push(row.profession);
    }

    const plans = [...characters.values()].filter(character => character.status !== null);

    for (const character of plans) {
      const choices = parsePlanChoices({ primary: character.primary, secondary: character.secondary, status: [character.status ?? ""], flexible: [character.flexible ? "yes" : "no"] });

      if (choices.outcome !== "ok") throw new Error("Invalid profession survey choices");
    }

    const mains = plans.filter(character => character.main);

    const lines = [
      `## Profession plans`,
      `${plans.length} character plans. Main characters: ${mains.length}. Alt characters: ${plans.length - mains.length}.`,
      `${plans.filter(character => character.status === "confirmed").length} confirmed; ${plans.filter(character => character.status === "tentative").length} tentative; ${plans.filter(character => character.flexible).length} can change for coverage.`,
    ];

    const label = (character: SurveyCharacter): string => {
      const exceptions = [character.main ? "" : "alt", character.status === "tentative" ? "tentative" : "", character.flexible ? "" : "fixed"].filter(Boolean);

      return `- ${character.name}${exceptions.length === 0 ? "" : ` (${exceptions.join(", ")})`}`;
    };

    for (const [heading, slot, catalog] of [["Primary", "primary", [...PRIMARY_PROFESSIONS, { code: UNDECIDED, label: "Undecided" }]], ["Secondary", "secondary", SECONDARY_PROFESSIONS]] as const) {
      lines.push("", `## ${heading} professions`);

      for (const option of catalog) {
        const selected = plans.filter(character => character[slot].includes(option.code));
        const mainCount = selected.filter(character => character.main).length;
        const target = COVERAGE_TARGET.includes(option.code) ? ` · target ${COVERAGE_MINIMUM} mains${mainCount < COVERAGE_MINIMUM ? ` · short ${COVERAGE_MINIMUM - mainCount}` : ""}` : "";

        if (option !== catalog[0]) lines.push("");

        lines.push(`### ${option.label}`, `Mains: ${mainCount} · Total: ${selected.length}${target}`);
        lines.push(...(selected.length === 0 ? ["None."] : selected.map(label)));
      }
    }

    const missing = [...members.values()].flatMap(member => member.raidRank && !member.responded ? [member.name] : []);
    lines.push("", `## Missing main responses`, `Raid-rank members: ${missing.length}`, ...(missing.length === 0 ? ["None."] : missing.map(name => `- ${name}`)));

    return lines;
  });
}

function safeName(name: string): string {
  return name.replace(/[\r\n\t\u200b-\u200f\u2060]/gu, " ").replace(/[@<>*_`~\\|[\]#]/gu, "").trim().slice(0, 100) || "Unnamed";
}

export function professionSurveyPages(lines: readonly string[], refreshedAt: string): readonly string[] {
  const limit = 1_750;
  const blocks = [...lines, "", `Last refreshed: ${refreshedAt}`, "Officers can discuss these results below. The bot edits only its result messages."].join("\n").split(/\n\n+/u);
  const pages: string[] = [];
  let content = "";
  let section = "";

  const append = (block: string): void => {
    content += `${content.length === 0 ? "" : "\n\n"}${block}`;
  };

  const flush = (): void => {
    if (content.length > 0) pages.push(content);
    content = "";
  };

  for (const block of blocks) {
    if (block.length === 0) continue;

    const rows = block.split("\n");

    if (rows.some(line => line.length > 1_700)) throw new Error("Profession survey line exceeds page size");

    const startsSection = rows[0]?.startsWith("## ") ?? false;

    if (startsSection) section = rows[0] ?? "";

    if (content.length + (content.length === 0 ? 0 : 2) + block.length <= limit) {
      append(block);
      continue;
    }

    flush();

    const contextual = rows[0]?.startsWith("### ") && section.length > 0 ? `${section}\n${block}` : block;

    if (contextual.length <= limit) {
      append(contextual);
      continue;
    }

    const firstEntry = rows.findIndex(line => line.startsWith("- "));

    if (firstEntry < 0) throw new Error("Profession survey group exceeds page size");

    const header = rows.slice(0, firstEntry);

    if (!startsSection && section.length > 0) header.unshift(section);

    const hasProfession = header.some(line => line.startsWith("### "));
    const continuedHeader = header.map(line => line.startsWith(hasProfession ? "### " : "## ") ? `${line} (continued)` : line).join("\n");
    let chunk = header.join("\n");
    let entries = 0;

    for (const entry of rows.slice(firstEntry)) {
      if (chunk.length + 1 + entry.length > limit) {
        if (entries === 0) throw new Error("Profession survey group header exceeds page size");

        append(chunk);
        flush();
        chunk = continuedHeader;
        entries = 0;
      }

      if (chunk.length + 1 + entry.length > limit) throw new Error("Profession survey group header exceeds page size");

      chunk += `\n${entry}`;
      entries += 1;
    }

    append(chunk);
  }

  flush();

  const legend = "Plan lists: main, confirmed, can change unless marked alt, tentative, fixed (cannot change).";

  return pages.map((page, index) => `**Results ${index + 1} / ${pages.length}**\n${legend}\n\n${page}`);
}
