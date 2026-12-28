import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ToolAccess } from "../../agent-tool-registry.ts";
import type { CharacterGear, GearCharacterMatch } from "../../stores/character-gear-store.ts";
import type { Chat } from "../../capabilities/chat-tool.ts";
import { RequestTime, defineContract, implement, strictFields, type Operation } from "../../capabilities/contract.ts";
import { strictParameters, trimmedCodePoints } from "../../capabilities/effect-parameters.ts";
import { defineCartridgeDefinition, namedProgress } from "../types.ts";

const MEMBER_GEAR_ACCESS = { access: "read", who: "member", where: "anywhere", private: true } as const satisfies ToolAccess;

const DESCRIPTION = "What a guild character has equipped, from the in-game addon scan: each worn item with its enchant, the worn slots that take an enchant and have none, and when the gear last changed. Pass the character's name (first and last, or the first name). A character with no scan has not run the current addon and the Tiger app yet, or has not logged out or used /reload since. For who can enchant a slot, use guild_crafts.";

const INVALID_MESSAGE = "Give the name of a character.";

const NOT_MEMBER_MESSAGE = "This read is for active guild members.";

const UNKNOWN_MESSAGE = "No active guild character has that name. Check the spelling, or read guild_facts for the roster.";

const SEVERAL_MESSAGE = "More than one active character fits that name. Ask which one.";

const SUGGESTION_MESSAGE = "No active guild character matches that exact name. Confirm which character you mean.";

const NO_SCAN_NOTE = "No gear scan yet. They need the current addon and the Tiger app, then log out or type /reload once, so the game writes the file.";

const STALE_SECONDS = 7 * 86_400;

const STALE_NOTE = "The gear last changed more than seven days ago, or they have not logged out since. Say when it last changed; newer gear may not be saved yet.";

const SLOT_NAMES: ReadonlyMap<number, string> = new Map([
  [1, "Head"], [2, "Neck"], [3, "Shoulder"], [5, "Chest"], [6, "Waist"], [7, "Legs"], [8, "Feet"], [9, "Wrist"], [10, "Hands"],
  [11, "Finger"], [12, "Finger"], [13, "Trinket"], [14, "Trinket"], [15, "Back"], [16, "Main hand"], [17, "Off hand"], [18, "Ranged"],
]);

const QUALITY = ["poor", "common", "uncommon", "rare", "epic", "legendary", "artifact", "heirloom"] as const;

const ENCHANT_RECIPES: ReadonlyMap<string, readonly string[]> = new Map([
  ["Chest", ["Enchant Chest"]], ["Wrist", ["Enchant Bracer"]], ["Hands", ["Enchant Gloves"]], ["Feet", ["Enchant Boots"]],
  ["Back", ["Enchant Cloak"]], ["Finger", ["Enchant Ring"]],
  ["Main hand", ["Enchant Weapon", "Enchant 2H Weapon"]], ["Off hand", ["Enchant Shield", "Enchant Weapon"]],
  ["Ranged", ["Scope"]],
]);

const WEAPON_RECIPES: ReadonlyMap<string, readonly string[]> = new Map([
  ["INVTYPE_SHIELD", ["Enchant Shield"]], ["INVTYPE_2HWEAPON", ["Enchant 2H Weapon"]],
  ["INVTYPE_WEAPON", ["Enchant Weapon"]], ["INVTYPE_WEAPONMAINHAND", ["Enchant Weapon"]], ["INVTYPE_WEAPONOFFHAND", ["Enchant Weapon"]],
  ["INVTYPE_HOLDABLE", []],
]);

const MEMBER_GEAR_SKILL = `---
name: member-gear
description: A character's worn gear from the addon scan: what enchants are missing, what a character has equipped, when it last changed, and whether the caller can make the missing enchants
tools: member_gear
uses: guild_crafts
---

# A character's gear and missing enchants

## When to use
Real requests:
- "what enchants is Rowan Vale missing, and can I make them?"

Other likely phrasings: "what is Nix Daemon wearing?", "does my alt have every enchant?", "is Alder missing any enchants?", "what chest does Birch have on?", "which of my slots have no enchant?", "do I need to enchant my gloves?", "can any enchanter here do my boots?".

This reads the gear that the addon saved for a character: its worn items and their enchants. Any active member can ask about any active guild character. It tells nothing about a character that has not run the current addon.<!-- if-skill:raid-logs --> "Make my healing better" or "help my DPS" is not a gear question: start with the skill \`raid-logs\`.<!-- /if-skill -->

## How
Order: \`member_gear\`<!-- if-tool:guild_crafts --> first, then \`guild_crafts\` for the slots it names<!-- /if-tool -->.
- \`member_gear({ character })\`: \`character\` is the first and last name, or the first name. It gives \`scanned\` (false when there is no scan), \`gearChangedAgo\` (the time since the gear last changed) and \`stale\`, \`missingEnchants\` (each \`slot\`, \`item\` and \`craftQueries\`), and \`items\` (each worn item with its \`slot\`, \`quality\`, \`enchant\`, and \`takesEnchant\`). An item that has \`enchant: null\` and \`takesEnchant: true\` is missing its enchant. \`main\` names the main of the character, so a member can find an alt. More than one match gives \`candidates\` (each \`character\` and \`class\`): ask which one.
- Say when the gear last changed every time (\`gearChangedAgo\`). The addon saves a scan only when the gear changes, and the game writes it to disk at log out or /reload. So an old date can be right, and a new swap may not be saved yet. When \`stale\` is true, say that.
- When \`scanned\` is false, say it plainly: they may not run the current addon and the Tiger app yet, or they have not logged out or typed /reload since, because the game writes the file only then. Do not guess their gear and do not say they are missing enchants. Never say that nothing is missing.
- \`takesEnchant\` comes from the addon. Do not say that a slot should have an enchant when it does not take one, and do not list a slot that is not in \`missingEnchants\`.
<!-- if-tool:guild_crafts -->- For "can I make them": each entry of \`missingEnchants\` has \`craftQueries\`, the recipe names a crafter has for that slot: Chest \`Enchant Chest\`, Wrist \`Enchant Bracer\`, Hands \`Enchant Gloves\`, Feet \`Enchant Boots\`, Back \`Enchant Cloak\`, Finger \`Enchant Ring\`, Main hand \`Enchant Weapon\` or \`Enchant 2H Weapon\`, Off hand \`Enchant Shield\` or \`Enchant Weapon\`, Ranged \`Scope\` (an engineer makes it). For a weapon slot the list is already fitted to the item when the scan has its equip location (\`equipLoc\`): a shield gets only \`Enchant Shield\`, a two-hander only \`Enchant 2H Weapon\`, a one-hand or off hand weapon only \`Enchant Weapon\`, and a held item none. A scan with no \`equipLoc\` lists both: then pick by the item name, and never say a shield takes a weapon recipe. Call \`guild_crafts({ query, limit: 10 })\` for each query of each missing slot, with no cap on the number of slots. Add \`character\` with the name of the caller's own crafter to see what that one knows. Read the caller's characters with \`my_characters\` when you need to know which one that is. The result lists crafters and recipes from the shared in-game scans: say that, and say that a missing scan proves nothing about who knows a recipe. A slot with an empty \`craftQueries\` (head, shoulder, legs, waist, neck, trinket) has no enchanter recipe: its enchant usually comes from a reputation reward or a rare item. Say so, and do not call \`guild_crafts\` for it.
<!-- /if-tool -->
\`\`\`js
<!-- if-tool:guild_crafts -->const gear = JSON.parse(await tools.member_gear({ character: "Rowan Vale" }));
const wanted = (gear.missingEnchants ?? []).flatMap(slot => slot.craftQueries.map(query => ({ slot: slot.slot, query })));
const recipes = await Promise.all(wanted.map(({ query }) => tools.guild_crafts({ query, limit: 5 })));
return { gear, recipes: wanted.map(({ slot, query }, i) => ({ slot, query, found: JSON.parse(recipes[i]) })) };<!-- else -->return JSON.parse(await tools.member_gear({ character: "Rowan Vale" }));<!-- /if-tool -->
\`\`\`

## When not
<!-- if-skill:member-loot-gear -->- Loot lists, BiS and attendance: skill \`member-loot-gear\`. Which item is best for a slot: \`bis_list\` there.
<!-- /if-skill -->- <!-- if-tool:guild_crafts -->Who can craft an item, and what materials a craft needs: skill \`guild-crafts\`. <!-- /if-tool -->The caller's own professions: \`my_professions\`.
- What a talent spec is called, or class guides and general gear advice: \`web_search\` and \`game_lookup\` (skill \`wow-game-facts\`).
- A character that is not in the guild roster: this tool cannot read it.
`;

const who = { character: Schema.String, main: Schema.NullOr(Schema.String), class: Schema.String, spec: Schema.String };

export const MemberGearOutput = Schema.Union([
  Schema.Struct({ ...who, scanned: Schema.Literal(false), note: Schema.String }),
  Schema.Struct({
    ...who,
    scanned: Schema.Literal(true),
    basis: Schema.Literal("in_game_scan"),
    gearChangedAt: Schema.String,
    gearChangedAgo: Schema.String,
    stale: Schema.Boolean,
    missingEnchants: Schema.Array(Schema.Struct({
      slot: Schema.String, item: Schema.String, itemId: Schema.Int, equipLoc: Schema.NullOr(Schema.String), craftQueries: Schema.Array(Schema.String),
    })),
    items: Schema.Array(Schema.Struct({
      slot: Schema.String, item: Schema.String, quality: Schema.String, enchant: Schema.NullOr(Schema.String), takesEnchant: Schema.Boolean,
    })),
    itemsNote: Schema.String,
    note: Schema.optionalKey(Schema.String),
  }),
]);

export type MemberGearOutput = typeof MemberGearOutput.Type;

export const MemberGearRefusal = Schema.Struct({
  error: Schema.String,
  candidates: Schema.optionalKey(Schema.Array(Schema.Struct({ character: Schema.String, class: Schema.String }))),
});

export type MemberGearRefusal = typeof MemberGearRefusal.Type;

export interface GearReads {
  readonly characters: (name: string) => Operation<GearCharacterMatch>;
  readonly gear: (characterId: number) => Operation<CharacterGear | null>;
}

export class MemberGearAccess extends Context.Service<MemberGearAccess, {
  readonly memberReads: () => Operation<GearReads | null>;
}>()("tiger/capabilities/MemberGearAccess") {}

function ageText(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3_600);

  if (days >= 1) return `${days} ${days === 1 ? "day" : "days"}`;

  return hours >= 1 ? `${hours} ${hours === 1 ? "hour" : "hours"}` : "under an hour";
}

function craftQueries(slot: string, equipLoc: string | null): readonly string[] {
  const fitted = slot === "Main hand" || slot === "Off hand" ? WEAPON_RECIPES.get(equipLoc ?? "") : undefined;

  return fitted ?? ENCHANT_RECIPES.get(slot) ?? [];
}

function describe(person: { readonly character: string; readonly main: string | null; readonly class: string; readonly spec: string }, gear: CharacterGear, nowSeconds: number): MemberGearOutput {
  const age = Math.max(0, nowSeconds - gear.scannedAt);
  const stale = age > STALE_SECONDS;
  const items = gear.items.map(item => ({ ...item, slotName: SLOT_NAMES.get(item.slot) ?? `Slot ${item.slot}` }));

  const reply = {
    ...person,
    scanned: true as const,
    basis: "in_game_scan" as const,
    gearChangedAt: new Date(gear.scannedAt * 1000).toISOString(),
    gearChangedAgo: ageText(age),
    stale,
    missingEnchants: items.filter(item => item.missing_enchant).map(item => {
      const equipLoc = item.equip_loc ?? null;

      return { slot: item.slotName, item: item.item_name, itemId: item.item_id, equipLoc, craftQueries: craftQueries(item.slotName, equipLoc) };
    }),
    items: items.map(item => ({
      slot: item.slotName,
      item: item.item_name,
      quality: QUALITY[item.quality] ?? "unknown",
      enchant: item.enchant_name ?? (item.enchant_id > 0 ? `Enchant #${item.enchant_id}` : null),
      takesEnchant: item.can_enchant,
    })),
    itemsNote: items.length === 0 ? "The scan found nothing worn." : "Only worn items are listed. A slot that is not listed was empty in the scan.",
  };

  return stale ? { ...reply, note: STALE_NOTE } : reply;
}

const MemberGearInput = Schema.Struct({ character: trimmedCodePoints(1, 48) });

export const memberGearContract = defineContract({
  name: "member_gear",
  description: DESCRIPTION,
  access: MEMBER_GEAR_ACCESS,
  parameters: strictParameters(MemberGearInput),
  chat: { arguments: "required", invalid: INVALID_MESSAGE } as const satisfies Chat,
  decodeOptions: strictFields,
  input: MemberGearInput,
  output: MemberGearOutput,
  failure: MemberGearRefusal,
  annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
});

const refuse = (refusal: MemberGearRefusal) => Effect.fail(refusal);

export const memberGear = implement(memberGearContract, ({ character }) => Effect.gen(function*() {
  const access = yield* MemberGearAccess;
  const { now } = yield* RequestTime;
  const reads = yield* access.memberReads();

  if (reads === null) return yield* refuse({ error: NOT_MEMBER_MESSAGE });
  const found = yield* reads.characters(character);
  const [only] = found.candidates;

  if (only === undefined) return yield* refuse({ error: UNKNOWN_MESSAGE });

  if (found.kind === "suggestion" || found.candidates.length > 1) {
    return yield* refuse({
      error: found.candidates.length > 1 ? SEVERAL_MESSAGE : SUGGESTION_MESSAGE,
      candidates: found.candidates.slice(0, 8).map(row => ({ character: row.name, class: row.className })),
    });
  }

  const person = { character: only.name, main: only.main, class: only.className, spec: only.spec };
  const gear = yield* reads.gear(only.id);

  if (gear === null) return { ...person, scanned: false as const, note: NO_SCAN_NOTE };

  return describe(person, gear, Math.floor(Date.parse(now) / 1000));
}));

export const memberGearCartridge = defineCartridgeDefinition({
  id: "member-gear",
  audience: "member",
  placement: { beforeGroup: "specs", beforeTool: "set_my_character_spec" },
  contracts: [memberGearContract] as const,
  access: { member_gear: MEMBER_GEAR_ACCESS } as const,
  progress: {
    member_gear: namedProgress("character", name => `Checking what ${name} is wearing.`, "Checking what a character is wearing."),
  } as const,
  skills: [
    {
      file: "member-gear.md",
      markdown: MEMBER_GEAR_SKILL,
    },
  ] as const,
  prompt: {
    sources: {
      rules: [
        availableTools => availableTools.has("guild_crafts")
          ? "- For what a guild character has equipped, which of their slots miss an enchant, or whether the caller can make the missing enchants, use member_gear and then guild_crafts (skill member-gear). Say when the gear last changed. If the character has no scan, say that they need the current addon and the Tiger app, then log out or type /reload once."
          : "- For what a guild character has equipped or which of their slots miss an enchant, use member_gear (skill member-gear). Say when the gear last changed. If the character has no scan, say that they need the current addon and the Tiger app, then log out or type /reload once.",
      ],
    },
    activeMemberVisibility: ["member_gear results"],
  },
});
