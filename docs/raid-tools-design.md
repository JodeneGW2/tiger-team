# Raid Tools design rules

This file keeps the product rules of Raid Tools that the code cannot show.
`addon/TigerQuartermaster/RaidTools.lua` and the tests in `addon/test/` show how each part works.
[The addon README](../addon/README.md) gives the member guide and the commands.
[API evidence](../addon/API-EVIDENCE.md) gives the client limits and the game calls that are not verified in game.

## One guild, two nights

- Wednesday and Sunday are two schedules of one roster. Show them only as night names.
  Never show them as teams or sides. Never compare their results or totals.
- The boss that a raid lead picks opens for each raider in the raid, on a home night and as a fill-in.

## Our own work

- Do not copy the name, art, layout or text of another addon. Icons come from the game client, or they are our crest.
- Call the parts "Boss strategy" and "Pull check". Do not use "raid plan" or "raid check".
  The bot commands `/raid plan` and `/officer raid check` use these names.

## Privacy and tone

- A raider never sees the pass or fail result of another raider.
  Each check reply goes only to the lead who asked for it.
- The Fight recap gives facts. It has no rank, no score, no death count for each player and no "worst player" mark.

## Scope

- Raid Tools keeps no attendance record. The bot keeps the official record.
- Raid Tools keeps no loot history and sends no loot lines to chat. The Loot page runs loot, and Discord keeps the records.
- Each module has a switch in `Store.MODULES`. A new module adds its switch in the same change.
  A module that is off keeps its data.
- Only officer devices upload the `strategy_edit` event. A raid lead is always an officer,
  so other members need no upload route.

## Not built, because of the client

Do not plan these parts again until a client change removes the limit.

- Auto marks. Addon code cannot set a raid marker. The Lead bar uses the secure marker buttons of the game.
- Who pulled first, and an interrupt rotation from the casts of other players.
  Addons cannot read the combat log during a fight.
- Timer lines and pull check lines in raid chat. The package check refuses `SendChatMessage`.

## Words

- Write as a helpful guildmate. Use short sentences, and say what to do next.
- Do not blame a player. Do not joke about a wipe. Use no exclamation mark, except in `Pull!`.
- For a wait in combat, write `Wait for combat to end.`
- A refusal names who can do the action, for example `Only the raid lead and assistants can set a role.`
- An empty state says what fills it.
