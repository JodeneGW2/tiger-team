---
name: discord-undo-and-settings
description: Officer: undo the bot's last Discord change, list recent changes, change the server name, description, system channel or AFK channel
tools: undo, recent_admin_changes, guild_settings
---

# Undo and server settings (officers and the GM)

## When to use
Real requests:
- "undo"
- "undo my last change"
- "undo that last channel you made"
Other likely phrasings: "what did the bot change today", "rename the server to Tiger Team Forever", "set the system messages channel to #general".

## How
- Order: `recent_admin_changes` first, then `undo`. `guild_settings` needs no other call, except `list_channels` for a channel ID.
- `recent_admin_changes({ limit })`: the latest changes of the bot. Each has `changeId`, `requester`, `state`, `result`, `completedAt`, `steps` (short lines) and `touched` (the kind and the name of what each step changed, for example `channel_create scout-chat`). Read it to find the change that the officer means. In channels you can read, and your own DMs, `failures` can give a saved refusal with its step number, starting at 1. A `gm_only_officer_rank` reason means that only the GM could make that Officer-rank change. Earlier successful steps still apply. If the reason is unavailable or the list is empty, do not guess why a past step failed. A saved result is history, not the current server state.
- `undo({ changeId })`: restores a change by its ID while the values are unchanged. "undo" with no more words means the officer's latest change: read the list, take the newest change whose `requester` is `caller.id` from the request data, then undo it. If none is theirs, list the changes and ask which `changeId` to undo. Never undo another officer's change unless the officer names it. Read the result: `ok`, `state`, `result`. Say what the undo reversed, with the channel, role or member name from `touched` of `recent_admin_changes`. A delete, kick or ban cannot be undone; say so. Undo of a pin unpins the message, and undo of an unpin pins it again.
- `guild_settings({ name, description, systemChannelId, afkChannelId, verificationLevel, defaultNotifications })`: only the fields you pass change. Channel IDs come from `list_channels`. `verificationLevel` is 0 to 4. `defaultNotifications` is 0 (all messages) or 1 (mentions only).

```js
const recent = JSON.parse(await tools.recent_admin_changes({ limit: 20 }));
const mine = recent.changes.find(item => item.requester === "<caller.id>");
if (!mine) return recent;
return JSON.parse(await tools.undo({ changeId: mine.changeId }));
```

Server settings:

```js
return JSON.parse(await tools.guild_settings({ name: "Tiger Team Forever", systemChannelId: "<channel id>" }));
```

## After a guild settings change
{{evidence: discord-change}}

## When not
- If someone else or a later edit changed the value, undo refuses to overwrite it. Report that, do not force it.
- A request to undo a refused or empty request: there is nothing to undo; say so.
- The website and the bot's own code cannot be changed by any tool. Say so in one friendly line and point to an officer.
