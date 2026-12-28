---
name: guild-info
description: Tiger Team guild info: exact slash-command options, available bot tools, loot rules, how to apply, raid night rules
tools: search_knowledge, discover_capabilities
---

# Guild info from the site

## When to use
A member asks how the guild works. Real requests:
- "what can you even do"
- "what time is raid?" when only the standing schedule is asked (for real dates use `raid_schedule`)
Other likely phrasings: "how do I apply", "how does loot work", "what is the command to add a character", "what are the options for /away", "which tools can you use".

## How
For exact command help or a capability question, first call `discover_capabilities({})`. It returns the caller's public slash-command registration metadata and tool summaries: every subcommand, option type, required flag, choice, limit, autocomplete flag, context and permission, plus a one-sentence summary of each tool, its read/write effect and result privacy. It runs nothing and returns no tool parameter schemas. Answer from the exact fields. A member's result omits `/officer` and officer tools; never add them from memory.

Do not recite a command list from memory: the menus, subcommands and options change, and `discover_capabilities` has the current ones for this caller. Commands work in any channel and in a DM, and only the member sees the reply. The member can also just ask you in chat.

For "what can you do", use that same catalog and answer in your voice. Say that you cannot change the website or your own code. Mention Discord admin capabilities only when they are in the caller's catalog. For a tool in `blocked`, give its reason, such as ask me in an officers channel or a DM. Never say that you cannot do it.

Then use `search_knowledge({ query })` only for guild policy or site text that the command metadata does not cover. It searches the public FAQ, loot rules and standing raid schedule. `query` is a few words. It returns an array of `{ title, url, text }`. Answer from the text and name the page when it helps.

```js
const catalog = JSON.parse(await tools.discover_capabilities({}));
const away = catalog.commands.find(command => command.name === "away");
const found = JSON.parse(await tools.search_knowledge({ query: "loot rules" }));
return { away, found };
```

## When not
- A real raid date or who signed up: `raid_schedule`, `raid_roster` (skill `raid-and-roster`). Guild-wide roster status: `guild_facts` (skill `guild-facts`).
- Game facts: skill `wow-game-facts`.
- Do not use site search as a substitute for exact command options or the caller's tool catalog: `discover_capabilities` owns those facts.
- You cannot change the website or your own code. Say so in one friendly line and point to an officer.
