import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { chatTool } from "./capabilities/chat-tool.ts";
import { findLeaseLost } from "./capabilities/lease.ts";
import type { ReadOnlyTextTool } from "@tiger/core/text-model";
import { checkMacro as macroCapability, MacroChecker, type MacroIssue, type MacroLine, type NameCheck, type MacroReport } from "./capabilities/macros.ts";
import { editDistance } from "./edit-distance.ts";
import { FOREVER_SPELLS } from "./forever-spells.ts";
import { createGameLookupCache, foreverSearch, keepBounded, type ForeverMatch, type GameLookupCacheState } from "./game-lookup.ts";

const MACRO_LIMIT = 255;

const COMMANDS: ReadonlyMap<string, string> = new Map(Object.entries({
  cast: "casts a spell or uses an item", use: "uses an item or casts a spell (the item wins a name clash)", castsequence: "steps through a list of spells, one per press",
  castrandom: "casts a random spell of the list", userandom: "uses a random item of the list", usetoy: "uses a toy", cancelaura: "removes one of your auras", cancelform: "leaves your shapeshift form",
  cancelqueuedspell: "removes the queued spell", stopcasting: "interrupts the cast or channel", stopspelltarget: "cancels a spell that waits for a target", startattack: "starts auto-attack", stopattack: "stops auto-attack",
  changeactionbar: "changes the action bar page", swapactionbar: "swaps two action bar pages", target: "targets a unit by name or token", targetexact: "targets by exact name", targetenemy: "cycles hostile units",
  targetenemyplayer: "cycles hostile players", targetfriend: "cycles friendly units", targetfriendplayer: "cycles friendly players", targetparty: "cycles party members", targetraid: "cycles raid members",
  targetlastenemy: "targets the last enemy", targetlastfriend: "targets the last friend", targetlasttarget: "targets your last target", focus: "sets the focus target", clearfocus: "clears the focus",
  cleartarget: "drops the target", assist: "targets what another unit targets", equip: "equips an item", equipslot: "equips an item in a slot", equipset: "switches an equipment set", dismount: "dismounts",
  leavevehicle: "leaves the vehicle", follow: "follows a unit", trade: "opens trade", inspect: "inspects a unit", petattack: "sends the pet at the target", petassist: "pet assists you", petdefensive: "pet defensive",
  petpassive: "pet passive", petfollow: "pet follows", petstay: "pet stays", petmoveto: "pet moves to the cursor", petdismiss: "dismisses the pet", petautocaston: "turns pet autocast on",
  petautocastoff: "turns pet autocast off", petautocasttoggle: "toggles pet autocast", summonpet: "summons a battle pet", dismisspet: "dismisses the battle pet", randomfavoritepet: "summons a random favorite pet",
  say: "says text nearby", yell: "yells", party: "party chat", raid: "raid chat", guild: "guild chat", officer: "officer chat", battleground: "battleground chat", rw: "raid warning", whisper: "whispers",
  reply: "replies to the last whisper", emote: "emotes", afk: "sets AFK", dnd: "sets DND", join: "joins a channel", leave: "leaves a channel", script: "runs Lua", run: "runs Lua", click: "clicks a button",
  stopmacro: "stops the rest of the macro", console: "changes a client option", random: "rolls a number", reload: "reloads the UI", logout: "logs out", quit: "quits the game", played: "shows time played",
  time: "shows the time", who: "searches players", help: "shows help", dump: "prints a value", targetmarker: "sets a raid marker", worldmarker: "places a world marker", readycheck: "starts a ready check",
  maintank: "sets main tank", mainassist: "sets main assist", invite: "invites a player", uninvite: "removes from the group", promote: "promotes a member", duel: "challenges to a duel", forfeit: "forfeits a duel",
  pvp: "toggles PvP", castglyph: "uses a glyph", startattack_: "starts auto-attack", tar: "targets a unit (short for target)", c: "short for cast", s: "short for say", p: "short for party", g: "short for guild",
  i: "short for invite", w: "short for whisper", r: "short for reply", e: "short for emote", y: "short for yell", sit: "sits", stand: "stands", dance: "dances", wave: "waves", cheer: "cheers", roar: "roars", salute: "salutes", laugh: "laughs", cry: "cries", flex: "flexes",
}));

const CONDITIONALS = new Set([
  "actionbar", "bar", "bonusbar", "btn", "button", "canexitvehicle", "channeling", "combat", "cursor", "dead", "equipped", "exists", "extrabar", "flyable", "flying", "form", "stance", "group", "harm", "help",
  "indoors", "outdoors", "known", "mod", "modifier", "mounted", "overridebar", "party", "pet", "petbattle", "possessbar", "raid", "resting", "spec", "stealth", "swimming", "unithasvehicleui", "vehicleui",
  "worn", "advflyable", "channeling", "talent", "pvptalent", "covenant", "shapeshift", "nochanneling", "casting", "checkedcast", "checkedcursor", "player", "tank", "healer", "damager",
]);

const UNITS = /^(?:player|target|focus|mouseover|pet|none|cursor|vehicle|softenemy|softfriend|softinteract|targettarget|targettargettarget|focustarget|mouseovertarget|pettarget|party[1-4]|partypet[1-4]|raid(?:[1-9]|[1-3]\d|40)|raidpet(?:[1-9]|[1-3]\d|40)|arena[1-5]|boss[1-8]|nameplate(?:[1-9]|[1-3]\d|40)|party[1-4]target|raid(?:[1-9]|[1-3]\d|40)target)$/u;

const REMOVED_API: ReadonlyMap<string, string> = new Map(Object.entries({
  GetSpellInfo: "C_Spell.GetSpellInfo (returns a table)", GetSpellTexture: "C_Spell.GetSpellTexture", GetSpellCooldown: "C_Spell.GetSpellCooldown", GetSpellCharges: "C_Spell.GetSpellCharges",
  IsUsableSpell: "C_Spell.IsSpellUsable", GetItemInfo: "C_Item.GetItemInfo (nil until cached)", GetItemCount: "C_Item.GetItemCount", GetSpellBookItemName: "C_SpellBook.GetSpellBookItemName",
  GetNumSpellTabs: "C_SpellBook", GetTalentInfo: "C_Traits", GetNumTalentTabs: "C_Traits", GetAddOnMetadata: "C_AddOns.GetAddOnMetadata", UnitBuff: "C_UnitAuras.GetAuraDataByIndex or AuraUtil.FindAuraByName",
  UnitDebuff: "C_UnitAuras.GetAuraDataByIndex", UseContainerItem: "C_Container.UseContainerItem", GetContainerNumSlots: "C_Container.GetContainerNumSlots", GetContainerItemInfo: "C_Container.GetContainerItemInfo",
  CombatLogGetCurrentEventInfo: "nothing: the combat log is not available to addons on Forever", InterfaceOptions_AddCategory: "the Settings API", loadstring_untainted: "nothing: secure snippets are unavailable",
}));

const PROTECTED_API = new Set(["CastSpellByName", "CastSpellByID", "UseAction", "TargetUnit", "TargetLastTarget", "AssistUnit", "FocusUnit", "UseInventoryItem", "UseItemByName", "PetAttack", "StartAttack", "RunMacro", "RunMacroText"]);

const KNOWN_API = new Set([
  "print", "UnitName", "UnitExists", "UnitHealth", "UnitHealthMax", "UnitPower", "UnitPowerMax", "UnitIsDead", "UnitIsFriend", "UnitIsEnemy", "UnitCanAttack", "UnitClass", "UnitLevel", "UnitIsPlayer", "UnitGUID", "GetTime",
  "SendChatMessage", "SetRaidTarget", "GetRaidTargetIndex", "DoEmote", "PlaySound", "ReloadUI", "SetCVar", "GetCVar", "GetBuildInfo", "IsInRaid", "IsInGroup", "GetNumGroupMembers", "IsShiftKeyDown", "IsControlKeyDown",
  "IsAltKeyDown", "InCombatLockdown", "IsMounted", "IsFlying", "IsStealthed", "IsResting", "GetShapeshiftForm", "GetNumShapeshiftForms", "GetUnitName", "GetRealmName", "GetMouseFoci", "SetTarget", "ClearTarget",
  "string.format", "string.sub", "string.find", "string.lower", "string.upper", "tostring", "tonumber", "table.insert", "math.floor", "math.max", "math.min", "math.random", "pcall", "select", "type", "pairs", "ipairs",
  "C_Spell.GetSpellInfo", "C_Spell.GetSpellCooldown", "C_Spell.IsSpellUsable", "C_Spell.GetSpellTexture", "C_Item.GetItemInfo", "C_Item.GetItemCount", "C_Timer.After", "C_Map.SetUserWaypoint", "C_SpellBook.GetSpellBookItemName",
  "C_Container.UseContainerItem", "C_Container.GetContainerNumSlots", "C_UnitAuras.GetAuraDataByIndex", "C_ChatInfo.SendChatMessage", "SetRaidTargetIcon",
]);

type Lookup = (name: string) => Promise<readonly ForeverMatch[] | null>;

interface Reference {
  readonly name: string;
  readonly line: number;
  readonly rank?: number | undefined;
  readonly kinds: readonly ("spell" | "item")[];
}

function groups(text: string) {
  const found: string[] = [];
  let rest = text.trim();

  while (rest.startsWith("[")) {
    const close = rest.indexOf("]");

    if (close < 0) return { groups: found, rest, error: "A bracket [ has no closing ]." };
    found.push(rest.slice(1, close));
    rest = rest.slice(close + 1).trimStart();
  }

  return { groups: found, rest };
}

function checkGroup(body: string, line: number, issues: MacroIssue[]): string {
  if (body.trim() === "") return "always (empty group)";
  const parts: string[] = [];

  for (const raw of body.split(",")) {
    const option = raw.trim();

    if (option === "") { issues.push({ line, severity: "error", message: "An empty option between commas in [...]." }); continue; }

    const target = /^(?:@|target=)(.*)$/u.exec(option);

    if (target) {
      if (!UNITS.test(target[1] ?? "")) issues.push({ line, severity: "error", message: `"${option}" is not a valid unit. Use player, target, focus, mouseover, pet, party1 to party4, raid1 to raid40 or similar.` });
      parts.push(`target ${target[1]}`);
      continue;
    }

    const [head = "", argument] = option.split(":", 2);
    const bare = head.trim().toLowerCase().replace(/^no(?=[a-z])/u, "");

    if (!CONDITIONALS.has(head.trim().toLowerCase()) && !CONDITIONALS.has(bare)) issues.push({ line, severity: "error", message: `"${head.trim()}" is not a macro option. Check the spelling.` });
    parts.push(argument === undefined ? option : `${head.trim()} = ${argument}`);
  }

  return parts.join(" and ");
}

function checkLua(code: string, line: number, issues: MacroIssue[]): string {
  const stripped = code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu, '""');
  const open = [...stripped].filter(char => "([{".includes(char)).length;
  const close = [...stripped].filter(char => ")]}".includes(char)).length;

  if (open !== close) issues.push({ line, severity: "error", message: "The Lua has unbalanced brackets or parentheses." });

  if ((code.match(/(?<!\\)"/gu) ?? []).length % 2 === 1 && !code.includes("'")) issues.push({ line, severity: "error", message: "The Lua has an unclosed quote." });
  const calls = new Set([...stripped.matchAll(/\b([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)\s*\(/gu)].map(match => match[1] ?? ""));

  for (const call of calls) {
    const replacement = REMOVED_API.get(call);

    if (replacement !== undefined) issues.push({ line, severity: "error", message: `${call} is missing on the Forever client. Use ${replacement}.` });
    else if (PROTECTED_API.has(call)) issues.push({ line, severity: "warning", message: `${call} is protected: it fails from a /run line in combat. Use a /cast or /target line for it.` });
    else if (!KNOWN_API.has(call) && !["function", "if", "for", "while", "and", "or", "not"].includes(call)) issues.push({ line, severity: "warning", message: `${call} is not on the list of calls that I can check for the Forever client. Test it in game with /dump or /api.` });
  }

  return "runs a Lua script";
}

const numericReference = /^(?:[\d\s]+|(?:item|spell):\d+)$/iu;

const rankOf = (reference: string): { readonly name: string; readonly rank?: number } => {
  const text = reference.replace(/^!/u, "");
  const match = /^(.*?)\s*\(\s*rank\s+(\d+)\s*\)\s*$/iu.exec(text);

  return match ? { name: (match[1] ?? "").trim(), rank: Number(match[2]) } : { name: text.trim() };
};

function parseMacro(text: string) {
  const issues: MacroIssue[] = [];
  const references: Reference[] = [];
  const lines: MacroLine[] = [];
  const all = text.replace(/\r\n?/gu, "\n").split("\n");

  all.forEach((raw, offset) => {
    const n = offset + 1;
    const line = raw.trim();

    if (line === "") { issues.push({ line: n, severity: "warning", message: "An empty line. It costs a character and does nothing." });

 return; }

    const meta = /^#(show|showtooltip)\b\s*(.*)$/iu.exec(line);

    if (meta) {
      if (n !== 1) issues.push({ line: n, severity: "warning", message: `#${meta[1]} works best on the first line.` });
      const argument = (meta[2] ?? "").trim();

      for (const clause of argument.split(";")) {
        const parsed = groups(clause);

        if (parsed.error) issues.push({ line: n, severity: "error", message: parsed.error });

        for (const group of parsed.groups) checkGroup(group, n, issues);

        if (parsed.rest !== "" && !numericReference.test(parsed.rest)) references.push({ ...rankOf(parsed.rest), line: n, kinds: ["spell", "item"] });
      }

      lines.push({ n, text: line, explanation: argument === "" ? `#${meta[1]}: the button shows the icon${meta[1]?.toLowerCase() === "showtooltip" ? " and tooltip" : ""} of the first spell or item that the macro uses` : `#${meta[1]}: the button shows ${argument}` });

      return;
    }

    if (line.startsWith("#")) { issues.push({ line: n, severity: "warning", message: `${line.split(/\s/u)[0]} is not a macro metacommand. The client ignores it.` }); lines.push({ n, text: line, explanation: "ignored by the client" });

 return; }

    const command = /^\/([A-Za-z]+)\b\s*(.*)$/u.exec(line);

    if (!command) { issues.push({ line: n, severity: "error", message: "A macro line starts with /command or #metacommand." }); lines.push({ n, text: line, explanation: "not a valid macro line" });

 return; }

    const name = (command[1] ?? "").toLowerCase();
    const body = command[2] ?? "";

    if (!COMMANDS.has(name)) { issues.push({ line: n, severity: "error", message: `/${name} is not a macro command.` }); lines.push({ n, text: line, explanation: "unknown command" });

 return; }

    if (name === "run" || name === "script") { lines.push({ n, text: line, explanation: `/${name}: ${checkLua(body, n, issues)}` });

 return; }

    if (["cast", "use", "castsequence", "castrandom", "userandom", "cancelaura", "usetoy", "equip", "equipslot", "stopmacro", "target", "focus", "assist", "cleartarget", "clearfocus", "startattack", "stopattack", "petattack", "dismount", "stopcasting", "cancelform", "targetenemy", "targetfriend", "click", "equipset", "follow"].includes(name)) {
      const explanation: string[] = [];

      for (const clause of body.split(";")) {
        const parsed = groups(clause);

        if (parsed.error) { issues.push({ line: n, severity: "error", message: parsed.error }); continue; }

        const when = parsed.groups.map(group => checkGroup(group, n, issues));
        let rest = parsed.rest;

        if (name === "castsequence") rest = rest.replace(/^reset=[^\s]+\s*/iu, "");

        if (["cast", "use", "castsequence", "castrandom", "userandom", "cancelaura"].includes(name)) {
          const names = name === "castsequence" || name === "castrandom" || name === "userandom" ? rest.split(",") : [rest];

          for (const item of names) {
            const text = item.trim();

            if (text === "" && name !== "cast") { issues.push({ line: n, severity: "error", message: `/${name} names no spell or item.` }); continue; }

            if (text === "") continue;

            if (numericReference.test(text)) continue;
            const { name: spell, rank } = rankOf(text);
            references.push({ name: spell, line: n, rank, kinds: name === "cast" || name === "castsequence" || name === "castrandom" || name === "cancelaura" ? ["spell", "item"] : ["item", "spell"] });
          }
        } else if (rest !== "" && !["target", "focus", "assist", "follow", "click", "equipset", "equip", "equipslot", "stopmacro"].includes(name)) issues.push({ line: n, severity: "warning", message: `/${name} takes no name. "${rest}" is ignored.` });

        explanation.push(`${when.length > 0 ? `when ${when.map(item => `[${item}]`).join(" or ")}: ` : ""}${rest === "" ? COMMANDS.get(name) : `${COMMANDS.get(name)} (${rest})`}`);
      }

      lines.push({ n, text: line, explanation: `/${name}: ${explanation.join("; ") || COMMANDS.get(name)}` });

      return;
    }

    lines.push({ n, text: line, explanation: `/${name}: ${COMMANDS.get(name)}` });
  });

  return { lines, issues, references };
}

async function checkName(reference: Reference, lookup: Lookup): Promise<{ readonly check: NameCheck; readonly issue?: MacroIssue }> {
  const base = { name: reference.name, line: reference.line };
  const found = await lookup(reference.name);

  if (found === null) {
    if (reference.kinds[0] === "spell" && FOREVER_SPELLS.has(reference.name.toLowerCase())) {
      const check: NameCheck = { ...base, kind: "spell", found: true, source: "local list", rank: reference.rank };

      if (reference.rank === undefined) return { check };

      return { check, issue: { line: reference.line, severity: "warning", message: `I could not confirm rank ${reference.rank} of ${reference.name} because the Wowhead Forever lookup is unavailable.` } };
    }

    return { check: { ...base, kind: "unknown", found: false }, issue: { line: reference.line, severity: "warning", message: `"${reference.name}" is not verified: the Wowhead Forever lookup is unavailable. This is not an error. Show the macro and add one short note that ${reference.name} could not be verified.` } };
  }

  const same = found.filter(match => match.name.toLowerCase() === reference.name.toLowerCase());
  const spells = same.filter(match => match.kind === "spell" && match.category?.startsWith("Abilities"));
  const spellAny = same.filter(match => match.kind === "spell");
  const items = same.filter(match => match.kind === "item");
  const wantsSpell = reference.kinds[0] === "spell";
  const pool = (wantsSpell ? [spells, items, spellAny] : [items, spells, spellAny]).find(list => list.length > 0) ?? [];

  if (pool.length === 0) {
    const words = reference.name.split(/\s+/u);
    const more = words.length > 1 ? await Promise.all([words.slice(1).join(" "), words.slice(0, -1).join(" ")].map(part => lookup(part))) : [];
    const pooled = [...found, ...more.flatMap(list => list ?? [])].filter(match => match.kind === "spell" || match.kind === "item");
    const close = [...new Set(pooled.map(match => match.name))].filter(candidate => editDistance(candidate.toLowerCase(), reference.name.toLowerCase()) <= Math.max(2, Math.floor(reference.name.length / 4)));
    const near = (close.length > 0 ? close : [...new Set(found.map(match => match.name))]).slice(0, 4);

    return { check: { ...base, kind: "unknown", found: false, suggestions: near.length > 0 ? near : undefined }, issue: { line: reference.line, severity: "error", message: `"${reference.name}" is not a spell or item in WoW Forever.${near.length > 0 ? ` Did you mean: ${near.join(", ")}?` : ""}` } };
  }

  const first = pool[0];
  const kind = first?.kind === "item" ? "item" : "spell";

  const rankNumbers = pool.flatMap(match => {
    const value = /(\d+)/u.exec(match.rank ?? "")?.[1];

    return value === undefined ? [] : [Number(value)];
  });

  const ranks = [...new Set(rankNumbers)].sort((a, b) => a - b);
  const common = { ...base, kind, found: true, source: "lookup", category: first?.category, url: first === undefined ? undefined : `https://www.wowhead.com/forever/${first.kind}=${first.id}` } as const;

  if (reference.rank === undefined) return { check: { ...common, ranksKnown: ranks.length > 0 ? ranks : undefined } };

  if (ranks.length === 0) return { check: { ...common, rank: reference.rank }, issue: { line: reference.line, severity: "warning", message: `I could not confirm rank ${reference.rank} of ${reference.name}. Forever lists no ranks for it.` } };

  if (!ranks.includes(reference.rank) && reference.rank < Math.max(...ranks)) return { check: { ...common, rank: reference.rank, ranksKnown: ranks }, issue: { line: reference.line, severity: "warning", message: `I could not confirm rank ${reference.rank} of ${reference.name}. The ranks that I found are ${ranks.join(", ")}.` } };

  if (!ranks.includes(reference.rank)) return { check: { ...common, rank: reference.rank, ranksKnown: ranks }, issue: { line: reference.line, severity: "error", message: `${reference.name} has no rank ${reference.rank} in WoW Forever. Its ranks are ${ranks.join(", ")}.` } };

  return { check: { ...common, rank: reference.rank, ranksKnown: ranks } };
}

export async function checkMacro(text: string, lookup: Lookup): Promise<MacroReport> {
  const parsed = parseMacro(text);
  const issues = [...parsed.issues];
  const characters = [...text.replace(/\r\n?/gu, "\n")].length;
  const bytes = new TextEncoder().encode(text.replace(/\r\n?/gu, "\n")).length;

  if (characters > MACRO_LIMIT) issues.push({ line: 0, severity: "error", message: `The macro has ${characters} characters. The limit is ${MACRO_LIMIT}. Cut ${characters - MACRO_LIMIT}.` });
  else if (bytes > MACRO_LIMIT) issues.push({ line: 0, severity: "warning", message: `The macro has ${bytes} bytes because of non-ASCII characters. Keep it to ASCII to be safe.` });

  const unique = new Map<string, Reference>();

  for (const reference of parsed.references) unique.set(`${reference.name.toLowerCase()}:${reference.rank ?? ""}:${reference.line}`, reference);
  const checks = await Promise.all([...unique.values()].map(reference => checkName(reference, lookup)));
  const names = checks.map(item => item.check);

  for (const item of checks) if (item.issue) issues.push(item.issue);
  const ok = !issues.some(issue => issue.severity === "error");

  return { ok, characters, bytes, limit: MACRO_LIMIT, lines: parsed.lines, issues, names, codeBlock: ok ? `\`\`\`\n${text.replace(/\r\n?/gu, "\n").trimEnd()}\n\`\`\`` : undefined };
}

const LOOKUP_KEEP_NAMES = 500;

export interface ForeverLookupCacheState {
  readonly answered: Map<string, readonly ForeverMatch[]>;
  readonly lookup: GameLookupCacheState;
}

export function createForeverLookupCache(lookup: GameLookupCacheState = createGameLookupCache()): ForeverLookupCacheState {
  return { answered: new Map(), lookup };
}

export function foreverLookup(transport: typeof fetch, cache: ForeverLookupCacheState = createForeverLookupCache()): Lookup {
  const pending = new Map<string, Promise<readonly ForeverMatch[] | null>>();
  const { answered, lookup } = cache;

  return name => {
    const key = name.toLowerCase();
    const kept = answered.get(key);

    if (kept !== undefined) return Promise.resolve(kept);
    const hit = pending.get(key);

    if (hit) return hit;

    const search = foreverSearch(transport, name, "any", lookup).then(matches => {
      keepBounded(answered, key, matches, LOOKUP_KEEP_NAMES);

      return matches;
    }, error => {
      const lease = findLeaseLost(error);

      if (lease !== null) throw lease;

      return null;
    }).finally(() => pending.delete(key));

    pending.set(key, search);

    return search;
  };
}

export function macroTool(lookup: Lookup): ReadOnlyTextTool {
  return chatTool(macroCapability, Context.make(MacroChecker, macro => Effect.promise(() => checkMacro(macro, lookup))));
}

export function macrosIn(text: string): string[] {
  const blocks = [...text.matchAll(/```(?:[a-z]*\n)?([\s\S]*?)```/gu)].flatMap(match => {
    const block = (match[1] ?? "").trim();

    return /^(?:#show|\/)/mu.test(block) ? [block] : [];
  });

  if (blocks.length > 0) return blocks;
  const lines = text.split("\n").map(line => line.trim()).filter(line => /^(?:#show(?:tooltip)?\b|\/[a-z]+\b)/iu.test(line));

  return lines.length > 0 && lines.join("\n").length <= 600 ? [lines.join("\n")] : [];
}
