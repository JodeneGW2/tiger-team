import type { DiscordActionRow, DiscordMessagePayload } from "@tiger/core/discord";
import { signCommandId, stringOption, type CommandInput } from "./command-context.ts";
import { findLootGuideSection, LOOT_GUIDE_POLICY_URL, LOOT_GUIDE_SECTIONS, LOOT_GUIDE_TITLE, type LootGuideSection, type LootGuideSectionId } from "./loot-guide-data.ts";
import { FIELD_LIMIT, splitPost } from "./discord-format.ts";
import { ACCENT } from "./welcome.ts";

const SCOPE = "loot";

const DEFAULT_SECTION: LootGuideSectionId = "raiders";

const BUTTON_ROWS: readonly (readonly LootGuideSectionId[])[] = [
  ["raiders", "loot-masters", "officers"],
  ["updates", "privacy", "faq"],
];

function resolveSection(id: string | undefined): LootGuideSection {
  const found = id === undefined ? undefined : findLootGuideSection(id);

  if (found !== undefined) return found;
  const fallback = findLootGuideSection(DEFAULT_SECTION) ?? LOOT_GUIDE_SECTIONS[0];

  if (fallback === undefined) throw new Error("Loot guide has no sections.");

  return fallback;
}

export type GuideIds = ReadonlyMap<LootGuideSectionId, string>;

export async function signGuideIds(secret: string): Promise<GuideIds> {
  return new Map(await Promise.all(LOOT_GUIDE_SECTIONS.map(async section => [section.id, await signCommandId(SCOPE, "guide", section.id, secret)] as const)));
}

function lootGuideButtons(activeId: LootGuideSectionId, ids: GuideIds): DiscordActionRow[] {
  const rows: DiscordActionRow[] = [];

  for (const rowIds of BUTTON_ROWS) {
    const components: { readonly type: 2; readonly style: number; readonly label: string; readonly custom_id: string }[] = [];

    for (const id of rowIds) {
      const section = findLootGuideSection(id);
      const customId = ids.get(id);

      if (section === undefined || customId === undefined) continue;
      components.push({ type: 2, style: section.id === activeId ? 1 : 2, label: section.tab, custom_id: customId });
    }

    if (components.length > 0) rows.push({ type: 1, components });
  }

  return rows;
}

export function lootGuidePayload(sectionId: string | undefined, ids: GuideIds): DiscordMessagePayload {
  const section = resolveSection(sectionId);

  return {
    content: "",
    embeds: [{
      title: `${LOOT_GUIDE_TITLE} · ${section.title}`,
      url: LOOT_GUIDE_POLICY_URL,
      color: ACCENT,
      description: `${section.summary}\n\nFull loot policy: ${LOOT_GUIDE_POLICY_URL}`,
      fields: section.topics.flatMap(topic => splitPost(topic.text, FIELD_LIMIT).map(value => ({ name: topic.heading, value }))),
    }],
    components: lootGuideButtons(section.id, ids),
    allowed_mentions: { parse: [] },
  };
}

export const lootGuideCommandReply = (input: CommandInput, ids: GuideIds): Response =>
  Response.json({ type: 4, data: { ...lootGuidePayload(stringOption(input, "section"), ids), flags: 64 } });

export const lootGuideComponentReply = (sectionId: string, ids: GuideIds): Response =>
  Response.json({ type: 7, data: lootGuidePayload(sectionId, ids) });
