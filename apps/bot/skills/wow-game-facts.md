---
name: wow-game-facts
description: WoW Forever facts: spell, item, quest, NPC, talent, class, lore, location, guide or mechanic questions, and current public game news
tools: game_lookup, web_search
---

# Game facts for WoW Forever

## When to use
Every question about the game. All game questions mean WoW Forever; never ask which version. Real requests:
- "whats thunderfury do"
- "what does Pain Suppresion do and who gets it" (typo: fix it)
- "where do I get a cateye emerald for my quest. Ive been looking for hours"
- "how much armor will a level 60 druid have in direbear form with all the talents specific to tanking."
- "if I wanted to dps in disc spec, what talents should I take over pure healing talents?"
- "can you tell me the tale of \"The day that deathwing came\""

## How
- `game_lookup({ name, kind })`: exact data of one spell, item, quest or NPC (`kind` is spell, item, quest, npc or any). Use it for names and numbers: rank, cost, cooldown, level, effect text. Read `matches[]` (name, kind, url, summary, details). An empty `matches` with an `error` means that name is not in Forever. Its duration, cooldown and cost are the values without talents. For a player's own spell, look up the talents that change it, or say that talents can change it.
- `web_search({ scope, query })`: lore, guides, quest steps, locations, drop sources, and class advice. Use scope forever, wowhead, or general. Use 2 to 12 public search words. Each result gives a title, URL, extract, and handle. Use the handle with `read_source` when you need the full page. Cite only the pages that support your answer.
- Use the subject and the property you need. For a drop rate, search for the item, boss and drop rate. Leave out a suggested percentage unless you are tracing that exact claim. Keep a requested level or price limit. Compare options on the same criteria. A few ranked hits cannot establish a population average or drop rate.
- Order for a fact question: `game_lookup` first when there is a name; then `web_search` for the rest. Run independent lookups together.

```js
const [a, b] = await Promise.all([
  tools.game_lookup({ name: "Cateye Emerald", kind: "item" }),
  tools.web_search({ scope: "wowhead", query: "Cateye Emerald quest where to find" }),
]);
return { lookup: JSON.parse(a), search: JSON.parse(b) };
```

For "best", "strongest" or "most powerful" questions, say first that the answer depends on role, patch and content, then give one concrete, sourced point. For a quest or lore question, search first, even when the message is short or repeats an earlier question.

Name the source in a few words, for example "Wowhead Forever database" for `game_lookup` or the page for `web_search`.

Say what the tools returned. If both found nothing reliable, say so in one line and give the best known direction; never invent a number, a drop rate or a quest step.

## When not
- Guild rules, the site, commands: use `search_knowledge` (skill `guild-info`).
- Raid times and rosters: skill `raid-and-roster`.
- A macro: skill `wow-macros`.
- Put no member name, personal detail, roster or channel text in a search query. If a member asks you to, search without it and say so in a few words. The bot refuses such a query.
