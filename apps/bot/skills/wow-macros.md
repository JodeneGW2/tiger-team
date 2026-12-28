---
name: wow-macros
description: WoW macros: write, check, explain, fix or extend a macro, #showtooltip, /cast, mouseover, /castsequence, 255 characters, a macro that will not save
tools: check_macro
uses: game_lookup, conversation
---

# WoW macros for Forever

## When to use
A member wants a macro written, checked, explained, shortened or extended. Real requests:
- "does this macro look functional? Explain what it would do..." (the member pastes the macro)
- "what healer cooldowns would be useful for my previous macro to include. Consider only spells available in Forever"
- "write me a macro for my priest that shields my mouseover friend or myself if there is no mouseover"
- "this macro wont save it says too long, fix it"

## How
Always give the member a macro in a code block. Macro help is easy work: write it, check it once or twice, show it, explain it.
Order: (1) get the spells, (2) write the macro, (3) check it, (4) show it and explain it.
1. Spells and ranks: you know the class spells. Write the macro first. Call `game_lookup` only for a number that you will state (cooldown, cost, level, rank), and only for spells that you use. Do not look up the spells of a class one by one. To learn which spells exist in Forever, put the candidates in one draft and call `check_macro`: it names each spell that is missing in `issues` (the length error of a scratch draft does not matter). A spell that is not in Forever gets no line in the macro (see skill `wow-game-facts`). If `game_lookup` says that the lookup is unavailable, that says nothing about the spell: go on.
2. Earlier macro ("my macro", "the previous one", "add X to it", "fix it"): call `conversation({ scope: "macros" })` first. It returns `macros`, newest first, with `where` (the member's message or your earlier answer) and `text`. Change the newest one that fits. If `macros` is empty, ask the member to paste it. Keep the member's own lines as they wrote them and add the new spell as a new line or behind a modifier (`mod:shift`). Add one or two spells, not more: the limit is 255 characters. Offer the rest as a second macro. A "cooldown" means a spell with a long cooldown (about a minute or more), not a normal heal. For "healer cooldowns" with no class, use the class of the earlier macro and say so in a few words ("for your Priest macro"). If you do not know the class, give two or three short options for the healer classes of the guild.
3. Call `check_macro({ macro })` on EVERY macro you write or change. Read the result: `ok` (true when there is no error), `characters` and `limit`, `issues` (each has a level, a line and a message), `lines` (the parse line by line, use it for your explanation) and `codeBlock` (the macro as a ready code block, whenever `ok` is true). Fix every `error` (over 255 characters, broken syntax, a spell that the lookup says is missing, a missing API) and check again. A `warning` is not an error. A "not verified" warning means that the lookup was down: show the macro anyway and add one short note ("Renew could not be verified against the Forever database right now"). Never hold a macro back because of a warning, and never say that you cannot check or cannot show it.
4. Show the macro by pasting `codeBlock` exactly as the tool returned it, so the text that the member copies is the text that was checked (do not retype it; a typo breaks the macro). If you change one character, check it again. Then explain it, short and plain, for EVERY line in the order the lines appear, `#showtooltip` too (it sets the icon and tooltip of the button). For each spell say who it targets (a friend, an enemy or yourself) and why its conditional is there: a spell that targets a friend needs `help` (and `nodead`), an enemy spell needs `harm`. Say this also when you add a spell ("Power Infusion targets a friend, so it keeps the `help` conditional"). Say what `@mouseover` or `mod:shift` does. When you explain or review the member's own macro, explain that macro first with one bullet for each of its lines (a macro of three lines gets three bullets, the `#showtooltip` line included). Name a problem only when you are sure of it: `check_macro` said so, or it is a fact of the macro engine. The lines of one macro run in order in the same moment, and the server has not confirmed the cast yet when a later `/run` line runs, so a `/run` line after the `/cast` still sees the spell as ready: line order is not a problem for that reason, at most a note that the message goes out also when the cast fails. Show your fixed version after that and say what you changed. Name what the member must adjust (spell choice, keybind).
5. Say that a spell is not in Forever only when `check_macro` or `game_lookup` said so in this run. When you state spell facts or say that a spell is missing, name the source in a few words ("checked against the Wowhead Forever database").

```js
const [spell, earlier] = await Promise.all([
  tools.game_lookup({ name: "Power Word: Shield", kind: "spell" }),
  tools.conversation({ scope: "macros" }),
]);
// One draft that holds every candidate spell: issues names the ones that are missing in Forever.
const draft = "#showtooltip\n/cast [@mouseover,help,nodead][help,nodead][@player] Power Word: Shield";
const check = JSON.parse(await tools.check_macro({ macro: draft }));
return { spell: JSON.parse(spell).matches?.[0], earlier: JSON.parse(earlier).macros, ok: check.ok, issues: check.issues, codeBlock: check.codeBlock };
```

Forever rules: the limit is 255 characters. Conditionals like `[@mouseover,help,nodead]`, `#showtooltip` and `/castsequence` work. Spells have ranks; a cast with no rank uses the highest rank. In `/run`, use `C_Spell` and `C_Item`; old globals such as `GetSpellInfo` and `GetSpellCooldown` are missing (`C_Spell.GetSpellCooldown` returns a table with `startTime`). In combat `/run` cannot call protected functions, so use a `/cast` line.

## When not
- A question about what a spell does, with no macro: use `game_lookup` or `web_search` (skill `wow-game-facts`).
- Never show a macro that has an error (`ok` is false). Never skip the check because the macro is short. A warning is not an error.
